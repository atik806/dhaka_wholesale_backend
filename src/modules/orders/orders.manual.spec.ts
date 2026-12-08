import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { OrdersService, manualOrderTotals } from './orders.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import { guestEmailFor } from './guest-customer.js';
import { ManualOrderSchema } from './dto/manual-order.dto.js';
import type { OffersService } from '../offers/offers.service.js';
import type { PromotionsService } from '../offers/promotions.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

const clip = '00000000-0000-4000-8000-000000000001';
const earrings = '00000000-0000-4000-8000-000000000002';

const request = (patch: Record<string, unknown> = {}) =>
  ManualOrderSchema.parse({
    idempotency_key: 'manual-DW-261208-K7P4-abcdef',
    receipt_number: 'DW-261208-K7P4',
    source: 'facebook',
    area: 'inside',
    customer: {
      name: 'Rahima Akter',
      phone: '+880 1712-345678',
      address: 'House 12, Road 5, Bashundhara R/A',
    },
    items: [
      { product_id: clip, quantity: 3, unit_price: 120 },
      {
        product_id: earrings,
        quantity: 1,
        unit_price: 400,
        selected_color: 'Gold',
      },
    ],
    delivery_charge: 80,
    discount: 60,
    advance: 200,
    note: 'Call before delivery',
    ...patch,
  });

describe('manual order totals', () => {
  it('uses the agreed prices, discount and delivery charge', () => {
    expect(manualOrderTotals(request())).toEqual({
      itemsTotal: 760,
      discount: 60,
      subtotal: 700,
      shipping: 80,
      total: 780,
      advance: 200,
    });
  });

  it('never discounts below zero or takes more advance than the total', () => {
    expect(
      manualOrderTotals(request({ discount: 5000, advance: 5000 })),
    ).toMatchObject({ discount: 760, subtotal: 0, total: 80, advance: 80 });
  });
});

describe('manual order request', () => {
  it('normalises the phone and needs an address unless picked up', () => {
    expect(request().customer.phone).toBe('01712345678');
    expect(() =>
      request({ customer: { name: 'A', phone: '01712345678', address: '' } }),
    ).toThrow('Add the delivery address');
    expect(
      request({
        area: 'pickup',
        customer: { name: 'A', phone: '01712345678' },
      }).customer.address,
    ).toBe('');
  });

  it.each([
    [
      'a custom item without a shop product',
      { items: [{ quantity: 1, unit_price: 5 }] },
    ],
    [
      'a negative price',
      { items: [{ product_id: clip, quantity: 1, unit_price: -1 }] },
    ],
    ['no items', { items: [] }],
    ['an unknown source', { source: 'email' }],
  ])('rejects %s', (_label, patch) => {
    expect(
      ManualOrderSchema.safeParse({ ...request(), ...patch }).success,
    ).toBe(false);
  });
});

describe('recording a manual order', () => {
  let rpc: jest.Mock;
  let createUser: jest.Mock;
  let products: Array<Record<string, unknown>>;
  let service: OrdersService;

  beforeEach(() => {
    products = [
      {
        id: clip,
        name: 'Claw Clip',
        price: 150,
        images: ['clip.jpg'],
        stock_quantity: 10,
        stock: 'in-stock',
        sizes: [],
        colors: [],
      },
      {
        id: earrings,
        name: 'Pearl Earrings',
        price: 450,
        images: ['e.jpg'],
        stock_quantity: 4,
        stock: 'in-stock',
        sizes: [],
        colors: [{ name: 'Gold' }, { name: 'Silver' }],
      },
    ];
    rpc = jest.fn(() =>
      Promise.resolve({
        data: { order_id: 'order-1', replayed: false },
        error: null,
      }),
    );
    createUser = jest.fn(() =>
      Promise.resolve({ data: { user: { id: 'guest-1' } }, error: null }),
    );
    const client = {
      rpc,
      from: jest.fn((table: string) => {
        if (table === 'products')
          return {
            select: () => ({
              in: (_column: string, ids: string[]) => ({
                is: () =>
                  Promise.resolve({
                    data: products.filter((p) => ids.includes(p.id as string)),
                    error: null,
                  }),
              }),
            }),
          };
        if (table === 'profiles')
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () => Promise.resolve({ data: null }),
              }),
            }),
            upsert: () => Promise.resolve({ error: null }),
          };
        if (table === 'orders')
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({ data: { id: 'order-1' }, error: null }),
              }),
            }),
          };
        throw new Error(`Unexpected table ${table}`);
      }),
      auth: { admin: { createUser, deleteUser: jest.fn() } },
    };
    (createSupabaseAdminClient as jest.Mock).mockReturnValue(client);
    service = new OrdersService({} as OffersService, {} as PromotionsService);
  });

  it('files the order under the phone number with the agreed prices', async () => {
    await expect(
      service.createManualOrder(request(), 'admin-1'),
    ).resolves.toEqual({
      id: 'order-1',
    });
    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: guestEmailFor('01712345678') }),
    );
    const args = rpc.mock.calls[0][1];
    expect(rpc.mock.calls[0][0]).toBe('place_order');
    expect(args.p_user_id).toBe('guest-1');
    expect(args.p_idempotency_key).toBe('manual-DW-261208-K7P4-abcdef');
    expect(args.p_order).toMatchObject({
      original_subtotal: 760,
      coupon_discount: 60,
      discount_total: 60,
      combo_discount: 0,
      subtotal: 700,
      shipping_cost: 80,
      tax: 0,
      total: 780,
      payment_method: 'cod',
      delivery_zone: 'inside_dhaka',
      coupon_code: null,
      shipping_address: {
        firstName: 'Rahima Akter',
        phone: '01712345678',
        city: 'Inside Dhaka',
        order_note: 'Call before delivery',
        manual_order: {
          source: 'facebook',
          area: 'inside',
          receipt_number: 'DW-261208-K7P4',
          advance: 200,
          created_by: 'admin-1',
        },
      },
    });
    expect(args.p_items).toEqual([
      expect.objectContaining({
        product_id: clip,
        product_name: 'Claw Clip',
        price: 120,
        original_price: 150,
        quantity: 3,
      }),
      expect.objectContaining({
        product_id: earrings,
        price: 400,
        selected_color: 'Gold',
      }),
    ]);
    // The stored totals reconcile the way the database checks them.
    const o = args.p_order;
    expect(o.total).toBe(o.subtotal + o.shipping_cost + o.tax);
    expect(o.original_subtotal - o.discount_total).toBe(o.subtotal);
  });

  it('records store pickup as a free inside-Dhaka order', async () => {
    await service.createManualOrder(
      request({
        area: 'pickup',
        delivery_charge: 0,
        customer: { name: 'Walk In', phone: '01812345678' },
      }),
      'admin-1',
    );
    expect(rpc.mock.calls[0][1].p_order).toMatchObject({
      delivery_zone: 'inside_dhaka',
      shipping_cost: 0,
      shipping_address: { address: 'Store pickup', city: 'Store pickup' },
    });
  });

  it('refuses more units than are in stock without saving anything', async () => {
    await expect(
      service.createManualOrder(
        request({
          items: [
            {
              product_id: earrings,
              quantity: 5,
              unit_price: 400,
              selected_color: 'Gold',
            },
          ],
        }),
        'admin-1',
      ),
    ).rejects.toThrow('Insufficient stock for "Pearl Earrings"');
    expect(createUser).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('needs a valid colour for products that have colours', async () => {
    await expect(
      service.createManualOrder(
        request({
          items: [{ product_id: earrings, quantity: 1, unit_price: 400 }],
        }),
        'admin-1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects a product that left the shop', async () => {
    products = products.slice(0, 1);
    await expect(
      service.createManualOrder(request(), 'admin-1'),
    ).rejects.toThrow('no longer in the shop');
  });

  it('turns a last-unit race into a clear stock error', async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: { message: 'Insufficient stock for product' },
    });
    await expect(
      service.createManualOrder(request(), 'admin-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('reports other database failures as an internal error', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(
      service.createManualOrder(request(), 'admin-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
