import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import { OperationsService } from '../operations/operations.service.js';
import {
  SteadfastClient,
  steadfastConfigured,
  steadfastTrackingUrl,
} from './steadfast.client.js';
import {
  shipmentStatusFor,
  steadfastLabel,
  stepsTo,
  type ShipmentStatus,
} from './steadfast-status.js';

export const STEADFAST_COURIER = 'Steadfast';

export interface ShipmentRow {
  order_id: string;
  courier: string;
  tracking_number: string;
  tracking_url: string | null;
  status: ShipmentStatus;
  version: number;
  reason: string | null;
  expected_delivery: string | null;
  actual_cost: number | null;
}

export interface OrderRow {
  id: string;
  status: string;
  total: number;
  payment_status: string;
  shipping_address: Record<string, unknown> | null;
  order_items?: { product_name: string; quantity: number }[];
}

const ACTIVE: ShipmentStatus[] = [
  'dispatched',
  'in_transit',
  'delivery_failed',
];

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Amount the rider collects: nothing if paid, else the total less any advance. */
export function codAmount(order: OrderRow): number {
  if (order.payment_status === 'paid') return 0;
  const manual = order.shipping_address?.manual_order as
    { advance?: unknown } | undefined;
  const advance = Math.max(0, Number(manual?.advance) || 0);
  return Math.max(0, Math.round((Number(order.total) || 0) - advance));
}

/** The consignment Steadfast needs, built from a confirmed order. */
export function consignmentFor(order: OrderRow) {
  const a = order.shipping_address ?? {};
  const name =
    [text(a.firstName), text(a.lastName)].filter(Boolean).join(' ') ||
    text(a.name);
  const phone = text(a.phone)
    .replace(/\D/g, '')
    .replace(/^(?:00)?880/, '0');
  const address = [text(a.address), text(a.area), text(a.city)]
    .filter((part, i, all) => part && all.indexOf(part) === i)
    .join(', ');
  const problems = [
    !name && 'customer name',
    !/^01[3-9]\d{8}$/.test(phone) && 'a valid 11-digit mobile number',
    address.length < 5 && 'a delivery address',
  ].filter(Boolean);
  if (problems.length)
    throw new BadRequestException(
      `The order needs ${problems.join(', ')} before booking Steadfast.`,
    );
  const items = (order.order_items ?? [])
    .map((i) => `${i.quantity} x ${i.product_name}`)
    .join(', ');
  const note = text(a.order_note);
  return {
    // The order id is the invoice, so Steadfast's webhooks lead straight back to it.
    invoice: order.id,
    recipient_name: name.slice(0, 100),
    recipient_phone: phone,
    recipient_address: address.slice(0, 250),
    cod_amount: codAmount(order),
    ...(items && { item_description: items.slice(0, 250) }),
    ...(note && { note: note.slice(0, 250) }),
  };
}

@Injectable()
export class SteadfastService {
  private readonly logger = new Logger(SteadfastService.name);
  constructor(
    private readonly ops: OperationsService,
    private readonly client: SteadfastClient = new SteadfastClient(),
  ) {}

  private get db() {
    return createSupabaseAdminClient();
  }

  async summary() {
    if (!steadfastConfigured())
      return { connected: false, balance: null, webhook: false };
    const balance = await this.client.balance().catch(() => null);
    return {
      connected: true,
      balance,
      webhook: Boolean(process.env.STEADFAST_WEBHOOK_TOKEN),
    };
  }

  private async shipment(orderId: string): Promise<ShipmentRow | null> {
    const { data, error } = await this.db
      .from('shipments')
      .select('*')
      .eq('order_id', orderId)
      .maybeSingle();
    if (error) throw new BadRequestException(error.message);
    return data as ShipmentRow | null;
  }

  /** Walk the shipment through each allowed step, re-reading the version each time. */
  private async move(
    actor: string,
    orderId: string,
    fields: Pick<ShipmentRow, 'courier' | 'tracking_number' | 'tracking_url'>,
    steps: ShipmentStatus[],
    reason: string,
  ) {
    for (const status of steps) {
      const current = await this.shipment(orderId);
      await this.ops.mutate(actor, 'shipment.save', orderId, {
        version: current?.version ?? 0,
        ...fields,
        status,
        reason: ['delivery_failed', 'returning', 'returned'].includes(status)
          ? reason || 'Reported by Steadfast'
          : (current?.reason ?? ''),
        expected_delivery: current?.expected_delivery ?? null,
        actual_cost: current?.actual_cost ?? null,
      });
    }
    return this.shipment(orderId);
  }

  /** Book the parcel with Steadfast and mark the shipment dispatched. */
  async send(orderId: string, actor: string) {
    const existing = await this.shipment(orderId);
    if (existing?.courier === STEADFAST_COURIER)
      throw new ConflictException(
        `Already booked with Steadfast (tracking ${existing.tracking_number}).`,
      );
    if (existing && existing.status !== 'preparing')
      throw new ConflictException(
        `This order already went out with ${existing.courier}.`,
      );
    const { data: order, error } = await this.db
      .from('orders')
      .select(
        'id,status,total,payment_status,shipping_address,order_items(product_name,quantity)',
      )
      .eq('id', orderId)
      .maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'confirmed')
      throw new BadRequestException(
        order.status === 'pending'
          ? 'Confirm the order before booking the courier.'
          : `A ${order.status} order cannot be booked with Steadfast.`,
      );
    const consignment = await this.client.createOrder(consignmentFor(order));
    const fields = {
      courier: STEADFAST_COURIER,
      tracking_number: consignment.tracking_code,
      tracking_url: steadfastTrackingUrl(consignment.tracking_code),
    };
    try {
      const shipment = await this.move(
        actor,
        orderId,
        fields,
        existing ? ['dispatched'] : ['preparing', 'dispatched'],
        '',
      );
      return {
        shipment,
        courier_status: consignment.status ?? 'in_review',
        label: steadfastLabel(consignment.status ?? 'in_review'),
      };
    } catch (e) {
      // The parcel exists at Steadfast; make sure staff can still find it.
      this.logger.error(
        `Steadfast booked ${consignment.tracking_code} for ${orderId} but saving failed: ${(e as Error).message}`,
      );
      throw new ConflictException(
        `Booked with Steadfast (tracking ${consignment.tracking_code}) but the shipment could not be saved: ${(e as Error).message}. Enter the tracking code on the order by hand.`,
      );
    }
  }

  /** Apply a courier status to our shipment. Returns true when something changed. */
  private async apply(
    actor: string,
    shipment: ShipmentRow,
    raw: string,
    message = '',
  ) {
    const target = shipmentStatusFor(raw);
    if (!target) return false;
    const steps = stepsTo(shipment.status, target);
    if (!steps.length) return false;
    await this.move(
      actor,
      shipment.order_id,
      {
        courier: shipment.courier,
        tracking_number: shipment.tracking_number,
        tracking_url: shipment.tracking_url,
      },
      steps,
      [`Steadfast: ${steadfastLabel(raw)}`, message]
        .filter(Boolean)
        .join(' · '),
    );
    return true;
  }

  /** Live status from Steadfast for one order, saved onto the shipment. */
  async track(orderId: string, actor: string) {
    const shipment = await this.shipment(orderId);
    if (!shipment || shipment.courier !== STEADFAST_COURIER)
      throw new NotFoundException('This order has no Steadfast parcel.');
    const raw = await this.client.statusByTrackingCode(
      shipment.tracking_number,
    );
    const changed = await this.apply(actor, shipment, raw);
    return {
      shipment: changed ? await this.shipment(orderId) : shipment,
      courier_status: raw,
      label: steadfastLabel(raw),
      checked_at: new Date().toISOString(),
    };
  }

  /** Refresh every parcel still on the road. */
  async syncAll(actor: string) {
    const { data, error } = await this.db
      .from('shipments')
      .select('*')
      .eq('courier', STEADFAST_COURIER)
      .in('status', ACTIVE)
      .order('updated_at', { ascending: true })
      .limit(60);
    if (error) throw new BadRequestException(error.message);
    const result = { checked: 0, updated: 0, failed: 0 };
    for (const shipment of (data ?? []) as ShipmentRow[]) {
      result.checked++;
      try {
        const raw = await this.client.statusByTrackingCode(
          shipment.tracking_number,
        );
        if (await this.apply(actor, shipment, raw)) result.updated++;
      } catch (e) {
        result.failed++;
        this.logger.warn(
          `Steadfast sync failed for ${shipment.order_id}: ${(e as Error).message}`,
        );
      }
    }
    return result;
  }

  /** The staff account that webhook updates are recorded under. */
  private async systemActor(): Promise<string> {
    if (process.env.STEADFAST_ACTOR_ID) return process.env.STEADFAST_ACTOR_ID;
    const { data } = await this.db
      .from('admin_access')
      .select('user_id')
      .eq('enabled', true)
      .contains('groups', ['owner'])
      .limit(1)
      .maybeSingle();
    if (!data?.user_id)
      throw new ConflictException(
        'No owner account to record courier updates under',
      );
    return data.user_id as string;
  }

  /** Steadfast pushes status changes here (Settings > Webhook in the Steadfast portal). */
  async webhook(
    authorization: string | undefined,
    payload: Record<string, unknown>,
  ) {
    const token = process.env.STEADFAST_WEBHOOK_TOKEN;
    const expected = Buffer.from('Bearer ' + (token ?? ''));
    const actual = Buffer.from(authorization ?? '');
    if (
      !token ||
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    )
      throw new UnauthorizedException('Invalid webhook token');
    const ok = { status: 'success', message: 'Webhook received successfully.' };
    const invoice = text(payload.invoice);
    const code = text(payload.tracking_code);
    let query = this.db
      .from('shipments')
      .select('*')
      .eq('courier', STEADFAST_COURIER);
    if (/^[0-9a-f-]{36}$/i.test(invoice)) query = query.eq('order_id', invoice);
    else if (code) query = query.eq('tracking_number', code);
    else return ok;
    const { data } = await query.maybeSingle();
    const raw = text(payload.status) || text(payload.delivery_status);
    if (!data || !raw) return ok;
    await this.apply(
      await this.systemActor(),
      data as ShipmentRow,
      raw,
      text(payload.tracking_message),
    );
    return ok;
  }
}
