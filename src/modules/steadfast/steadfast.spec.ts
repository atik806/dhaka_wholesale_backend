import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import type { OperationsService } from '../operations/operations.service.js';
import { SteadfastClient } from './steadfast.client.js';
import {
  shipmentStatusFor,
  stepsTo,
  steadfastLabel,
} from './steadfast-status.js';
import {
  SteadfastService,
  codAmount,
  consignmentFor,
  type OrderRow,
} from './steadfast.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

const orderId = '3825114b-cf64-4eea-8f8d-40419026055e';
const order = (patch: Partial<OrderRow> = {}): OrderRow => ({
  id: orderId,
  status: 'confirmed',
  total: 880,
  payment_status: 'pending',
  shipping_address: {
    firstName: 'Rahima',
    lastName: 'Akter',
    phone: '+880 1712-345678',
    address: 'House 12, Road 5',
    city: 'Dhaka',
    order_note: 'Call first',
  },
  order_items: [{ product_name: 'Claw Clip', quantity: 2 }],
  ...patch,
});

describe('Steadfast statuses', () => {
  it.each([
    ['in_review', 'dispatched'],
    ['pending', 'in_transit'],
    ['Hold', 'in_transit'],
    ['delivered_approval_pending', 'delivered'],
    ['Partial Delivered', 'delivered'],
    ['cancelled', 'returning'],
    ['unknown', null],
    ['', null],
  ])('%s -> %s', (raw, expected) =>
    expect(shipmentStatusFor(raw)).toBe(expected),
  );

  it('only takes steps the database allows', () => {
    expect(stepsTo(null, 'dispatched')).toEqual(['preparing', 'dispatched']);
    expect(stepsTo('preparing', 'delivered')).toEqual([
      'dispatched',
      'delivered',
    ]);
    expect(stepsTo('in_transit', 'delivered')).toEqual(['delivered']);
    expect(stepsTo('delivered', 'in_transit')).toEqual([]);
    expect(stepsTo('in_transit', 'dispatched')).toEqual([]);
    expect(stepsTo('in_transit', 'in_transit')).toEqual([]);
  });

  it('labels statuses in plain English', () => {
    expect(steadfastLabel('in_review')).toBe('Booked, waiting for pickup');
    expect(steadfastLabel('something_new')).toBe('something new');
  });
});

describe('consignment', () => {
  it('collects the total less any advance, and nothing once paid', () => {
    expect(codAmount(order())).toBe(880);
    expect(
      codAmount(
        order({ shipping_address: { manual_order: { advance: 300 } } }),
      ),
    ).toBe(580);
    expect(codAmount(order({ payment_status: 'paid' }))).toBe(0);
  });

  it('is built from the order with a clean phone number', () => {
    expect(consignmentFor(order())).toEqual({
      invoice: orderId,
      recipient_name: 'Rahima Akter',
      recipient_phone: '01712345678',
      recipient_address: 'House 12, Road 5, Dhaka',
      cod_amount: 880,
      item_description: '2 x Claw Clip',
      note: 'Call first',
    });
  });

  it('says what is missing instead of booking a bad parcel', () => {
    expect(() =>
      consignmentFor(
        order({ shipping_address: { firstName: 'A', phone: '123' } }),
      ),
    ).toThrow('a valid 11-digit mobile number, a delivery address');
  });
});

describe('SteadfastService', () => {
  let shipment: Record<string, unknown> | null;
  let mutate: jest.Mock;
  let client: {
    createOrder: jest.Mock;
    statusByTrackingCode: jest.Mock;
    balance: jest.Mock;
  };
  let service: SteadfastService;

  beforeEach(() => {
    process.env.STEADFAST_API_KEY = 'k';
    process.env.STEADFAST_SECRET_KEY = 's';
    process.env.STEADFAST_WEBHOOK_TOKEN = 'hook-token';
    process.env.STEADFAST_ACTOR_ID = 'owner-1';
    shipment = null;
    mutate = jest.fn(
      (
        _actor: string,
        _action: string,
        id: string,
        data: Record<string, unknown>,
      ) => {
        shipment = {
          ...(shipment ?? {}),
          ...data,
          order_id: id,
          version: Number(data.version) + 1,
        };
        return Promise.resolve(shipment);
      },
    );
    const chain = (result: () => unknown) => {
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit', 'contains'])
        q[m] = () => q;
      q.maybeSingle = () => Promise.resolve({ data: result(), error: null });
      return q;
    };
    (createSupabaseAdminClient as jest.Mock).mockReturnValue({
      from: (table: string) =>
        chain(() => (table === 'orders' ? order() : shipment)),
    });
    client = {
      createOrder: jest.fn().mockResolvedValue({
        consignment_id: 1,
        invoice: orderId,
        tracking_code: 'SFR123',
        status: 'in_review',
      }),
      statusByTrackingCode: jest.fn().mockResolvedValue('delivered'),
      balance: jest.fn().mockResolvedValue(1500),
    };
    service = new SteadfastService(
      { mutate } as unknown as OperationsService,
      client as unknown as SteadfastClient,
    );
  });

  it('books the parcel and marks the shipment dispatched with tracking', async () => {
    const res = await service.send(orderId, 'admin-1');
    expect(client.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: orderId, cod_amount: 880 }),
    );
    expect(mutate.mock.calls.map((c) => c[3].status)).toEqual([
      'preparing',
      'dispatched',
    ]);
    expect(res.shipment).toMatchObject({
      courier: 'Steadfast',
      tracking_number: 'SFR123',
      tracking_url: 'https://steadfast.com.bd/t/SFR123',
      status: 'dispatched',
    });
    await expect(service.send(orderId, 'admin-1')).rejects.toThrow(
      'Already booked with Steadfast',
    );
  });

  it('refuses unconfirmed orders before calling the courier', async () => {
    (createSupabaseAdminClient as jest.Mock).mockReturnValue({
      from: (table: string) => {
        const q: Record<string, unknown> = {};
        for (const m of ['select', 'eq']) q[m] = () => q;
        q.maybeSingle = () =>
          Promise.resolve({
            data: table === 'orders' ? { ...order(), status: 'pending' } : null,
            error: null,
          });
        return q;
      },
    });
    await expect(service.send(orderId, 'admin-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(client.createOrder).not.toHaveBeenCalled();
  });

  it('tracks live and moves the shipment to delivered', async () => {
    shipment = {
      order_id: orderId,
      courier: 'Steadfast',
      tracking_number: 'SFR123',
      tracking_url: null,
      status: 'dispatched',
      version: 2,
      reason: '',
    };
    const res = await service.track(orderId, 'admin-1');
    expect(res.label).toBe('Delivered');
    expect(mutate).toHaveBeenCalledWith(
      'admin-1',
      'shipment.save',
      orderId,
      expect.objectContaining({ status: 'delivered', version: 2 }),
    );
  });

  it('accepts webhooks only with the right token', async () => {
    shipment = {
      order_id: orderId,
      courier: 'Steadfast',
      tracking_number: 'SFR123',
      tracking_url: null,
      status: 'in_transit',
      version: 3,
      reason: '',
    };
    await expect(service.webhook('Bearer nope', {})).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      service.webhook('Bearer hook-token', {
        invoice: orderId,
        status: 'cancelled',
        tracking_message: 'Customer refused',
      }),
    ).resolves.toEqual({
      status: 'success',
      message: 'Webhook received successfully.',
    });
    expect(mutate).toHaveBeenCalledWith(
      'owner-1',
      'shipment.save',
      orderId,
      expect.objectContaining({
        status: 'returning',
        reason: 'Steadfast: Cancelled, returning to shop · Customer refused',
      }),
    );
  });

  it('reports not connected without keys', async () => {
    delete process.env.STEADFAST_API_KEY;
    await expect(service.summary()).resolves.toEqual({
      connected: false,
      balance: null,
      webhook: false,
    });
  });
});

describe('SteadfastClient errors', () => {
  const reply = (status: number, body: string) =>
    jest.fn().mockResolvedValue(new Response(body, { status }));
  beforeEach(() => {
    process.env.STEADFAST_API_KEY = 'k';
    process.env.STEADFAST_SECRET_KEY = 's';
  });

  it('names bad keys, unknown tracking codes and validation errors', async () => {
    await expect(
      new SteadfastClient(
        reply(
          401,
          '{"status":401,"message":"Unauthorized Access (missing API credentials)"}',
        ),
      ).balance(),
    ).rejects.toThrow('rejected the API keys');
    await expect(
      new SteadfastClient(
        reply(401, 'Unauthorized Access'),
      ).statusByTrackingCode('NOPE'),
    ).rejects.toThrow("doesn't recognise tracking code NOPE");
    await expect(
      new SteadfastClient(
        reply(
          200,
          '{"status":400,"errors":{"recipient_phone":["The recipient phone field is required."]}}',
        ),
      ).createOrder({
        invoice: 'x',
        recipient_name: 'a',
        recipient_phone: '',
        recipient_address: 'abcde',
        cod_amount: 0,
      }),
    ).rejects.toThrow('Steadfast: The recipient phone field is required.');
  });

  it('sends the keys with a JSON Accept header', async () => {
    const fetcher = reply(200, '{"status":200,"current_balance":0}');
    await expect(new SteadfastClient(fetcher).balance()).resolves.toBe(0);
    expect(fetcher.mock.calls[0][1].headers).toMatchObject({
      'Api-Key': 'k',
      'Secret-Key': 's',
      Accept: 'application/json',
    });
  });
});
