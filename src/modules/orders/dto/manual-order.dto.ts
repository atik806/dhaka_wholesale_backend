import { z } from 'zod';
import { BdMobileSchema, MAX_CHECKOUT_ITEMS } from './create-order.dto.js';

/**
 * An order the shop took outside the website (phone call, Facebook,
 * Messenger, WhatsApp, walk-in) and records from Admin > Manual Receipt.
 * The admin sets the agreed unit prices, delivery charge and discount; stock
 * and the order history are handled exactly like a website order.
 */
export const MANUAL_ORDER_SOURCES = [
  'phone',
  'facebook',
  'messenger',
  'whatsapp',
  'walk-in',
  'other',
] as const;

export const MANUAL_ORDER_AREAS = ['inside', 'outside', 'pickup'] as const;

const Money = z.number().finite().min(0).max(10_000_000);

const ManualOrderItemSchema = z.object({
  product_id: z.string().uuid(),
  quantity: z.number().int().min(1).max(999),
  unit_price: Money,
  selected_size: z.string().max(100).nullable().optional(),
  selected_color: z.string().max(100).nullable().optional(),
});

export const ManualOrderSchema = z
  .object({
    // Generated once per receipt, so a double click or retry returns the
    // first order instead of recording the sale twice.
    idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
    receipt_number: z.string().trim().max(40).optional(),
    source: z.enum(MANUAL_ORDER_SOURCES),
    area: z.enum(MANUAL_ORDER_AREAS),
    customer: z.object({
      name: z.string().trim().min(1).max(100),
      phone: BdMobileSchema,
      address: z.string().trim().max(500).optional().default(''),
    }),
    items: z
      .array(ManualOrderItemSchema)
      .min(1, 'Add at least one product')
      .max(MAX_CHECKOUT_ITEMS),
    delivery_charge: Money.default(0),
    discount: Money.default(0),
    advance: Money.default(0),
    note: z.string().max(1000).optional(),
  })
  .refine(
    (order) => order.area === 'pickup' || order.customer.address.length >= 5,
    {
      message: 'Add the delivery address',
      path: ['customer', 'address'],
    },
  );

export type ManualOrderDto = z.infer<typeof ManualOrderSchema>;
