import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type {
  CreateOrderDto,
  CheckoutOrderDto,
} from './dto/create-order.dto.js';
import type { ManualOrderDto } from './dto/manual-order.dto.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import { OffersService } from '../offers/offers.service.js';
import { PromotionsService } from '../offers/promotions.service.js';
import {
  availableStock,
  calculateShippingCost,
  calculateTax,
  resolveVariant,
  variantImage,
  roundMoney,
  type VariantOptions,
} from '../../common/utils/commerce.js';
import { canTransitionOrder } from './order-state.js';
import { guestEmailFor } from './guest-customer.js';

type PromotionResult = Awaited<ReturnType<PromotionsService['apply']>>;

type OrderItemSnapshot = {
  product_id: string;
  product_name: string;
  product_image: string | null;
  price: number;
  original_price: number;
  quantity: number;
  selected_size: string | null;
  selected_color: string | null;
};

type PlaceOrderInput = {
  userId: string;
  dto: Pick<
    CreateOrderDto,
    | 'idempotency_key'
    | 'expected_total'
    | 'coupon_code'
    | 'shipping_address'
    | 'payment_method'
    | 'delivery_zone'
    | 'notes'
  >;
  promotion: PromotionResult;
  items: OrderItemSnapshot[];
};

/** Longest customer message kept on an order. */
export const ORDER_NOTE_MAX = 500;

/** The customer's optional checkout message, trimmed; null when empty. */
export function orderNote(notes?: string | null): string | null {
  const note = notes?.trim().slice(0, ORDER_NOTE_MAX);
  return note ? note : null;
}

/** Order address snapshot carrying the checkout message as `order_note`. */
export function withOrderNote<T extends object>(
  address: T,
  notes?: string | null,
): T & { order_note?: string } {
  const note = orderNote(notes);
  return note ? { ...address, order_note: note } : address;
}

const MANUAL_AREA_LABELS: Record<ManualOrderDto['area'], string> = {
  inside: 'Inside Dhaka',
  outside: 'Outside Dhaka',
  pickup: 'Store pickup',
};

/**
 * Money for a manual order, all rounded to the paisa. The discount never
 * exceeds the items and the advance never exceeds the total, so the stored
 * totals always reconcile (orders_totals_reconcile).
 */
export function manualOrderTotals(
  dto: Pick<
    ManualOrderDto,
    'items' | 'delivery_charge' | 'discount' | 'advance'
  >,
) {
  const itemsTotal = roundMoney(
    dto.items.reduce(
      (sum, item) => sum + roundMoney(item.unit_price) * item.quantity,
      0,
    ),
  );
  const discount = Math.min(roundMoney(dto.discount), itemsTotal);
  const subtotal = roundMoney(itemsTotal - discount);
  const shipping = roundMoney(dto.delivery_charge);
  const total = roundMoney(subtotal + shipping);
  const advance = Math.min(roundMoney(dto.advance), total);
  return { itemsTotal, discount, subtotal, shipping, total, advance };
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private supabase = createSupabaseAdminClient();
  constructor(
    private readonly offers: OffersService,
    private readonly promotions: PromotionsService,
  ) {}

  /**
   * The decrement_stock trigger fails the order_items insert with a
   * check_violation when a concurrent request already took the last
   * unit. That's a stock race, not a malformed request.
   */
  private isOversellError(message?: string) {
    return (
      !!message &&
      (message.includes('Insufficient stock') ||
        message.includes('check_violation'))
    );
  }

  /**
   * Fingerprint of what the customer asked for. A retried request with the
   * same idempotency key must match it; expected_total is excluded because
   * it is a client-side guard, not part of the order.
   */
  private requestHash(input: PlaceOrderInput) {
    const { dto, items } = input;
    return createHash('sha256')
      .update(
        JSON.stringify({
          coupon_code: dto.coupon_code ?? null,
          shipping_address: dto.shipping_address,
          payment_method: dto.payment_method,
          delivery_zone: dto.delivery_zone,
          note: orderNote(dto.notes),
          items: items.map((item) => [
            item.product_id,
            item.quantity,
            item.selected_size,
            item.selected_color,
          ]),
        }),
      )
      .digest('hex');
  }

  /**
   * Price check, then one place_order() transaction: the order header and
   * its items (whose insert decrements stock) commit or roll back together,
   * and a repeated idempotency key replays the original order.
   */
  private async placeOrder(input: PlaceOrderInput) {
    const { userId, dto, promotion, items } = input;
    const subtotal = promotion.subtotal;
    const shippingCost = calculateShippingCost(dto.delivery_zone);
    const tax = calculateTax(subtotal);
    const total = subtotal + shippingCost + tax;

    if (
      dto.expected_total !== undefined &&
      Math.abs(roundMoney(total) - dto.expected_total) > 0.005
    ) {
      throw new ConflictException(
        'Checkout totals changed. Review the updated total and place your order again.',
      );
    }

    return this.submitOrder({
      userId,
      idempotencyKey: dto.idempotency_key ?? null,
      requestHash: this.requestHash(input),
      order: {
        subtotal: roundMoney(subtotal),
        shipping_cost: shippingCost,
        tax: roundMoney(tax),
        total: roundMoney(total),
        // The customer's optional message rides on the order's address
        // snapshot (no column needed); the profile's saved address below
        // never gets it.
        shipping_address: withOrderNote(dto.shipping_address, dto.notes),
        payment_method: dto.payment_method,
        delivery_zone: dto.delivery_zone,
        original_subtotal: roundMoney(promotion.original_subtotal),
        combo_discount: roundMoney(promotion.combo_discount),
        coupon_discount: roundMoney(promotion.coupon_discount),
        discount_total: roundMoney(promotion.discount_total),
        coupon_code: promotion.coupon_code,
        applied_combos: promotion.applied_combos,
        coupon_max_redemptions:
          promotion.coupon_limits?.max_redemptions ?? null,
        coupon_per_customer_limit:
          promotion.coupon_limits?.per_customer_limit ?? null,
      },
      items,
    });
  }

  /**
   * One place_order() transaction: the order header and its items (whose
   * insert decrements stock and writes the stock ledger) commit or roll back
   * together, and a repeated idempotency key replays the original order.
   */
  private async submitOrder(input: {
    userId: string;
    idempotencyKey: string | null;
    requestHash: string;
    order: Record<string, unknown>;
    items: OrderItemSnapshot[];
  }) {
    const { data, error } = await this.supabase.rpc('place_order', {
      p_user_id: input.userId,
      p_idempotency_key: input.idempotencyKey,
      p_request_hash: input.requestHash,
      p_order: input.order,
      p_items: input.items,
    });

    if (error) {
      if (error.message?.includes('coupon_customer_limit_reached')) {
        throw new ConflictException(
          'You have already used this coupon the maximum number of times. Remove it and try again.',
        );
      }
      if (error.message?.includes('coupon_limit_reached')) {
        throw new ConflictException(
          'This coupon has just reached its usage limit. Remove it and try again.',
        );
      }
      if (error.message?.includes('idempotency_key_reused')) {
        throw new ConflictException(
          'This checkout was already submitted with different details. Refresh the page and try again.',
        );
      }
      if (this.isOversellError(error.message)) {
        throw new ConflictException('Insufficient stock for one or more items');
      }
      this.logger.error(`place_order failed: ${error.message}`);
      throw new InternalServerErrorException('Failed to create order');
    }

    const result = data as { order_id: string; replayed: boolean };
    return { orderId: result.order_id, replayed: result.replayed };
  }

  /**
   * Validated size/colour for each line, in line order. Fails the whole
   * request on the first invalid choice so nothing is stored.
   */
  private resolveVariants(
    lines: Array<{
      product: VariantOptions | null | undefined;
      selected_size?: string | null;
      selected_color?: string | null;
    }>,
  ) {
    return lines.map((line) => {
      const variant = resolveVariant(
        line.product ?? {},
        line.selected_size,
        line.selected_color,
      );
      if (variant.error !== undefined)
        throw new BadRequestException(variant.error);
      return variant;
    });
  }

  /**
   * Empty the server cart once the order is committed. Best effort: the
   * order already succeeded, so a failure here is logged, never surfaced
   * as a failed purchase and never undoes the order.
   */
  private async clearCart(userId: string, orderId: string) {
    const { error } = await this.supabase
      .from('cart_items')
      .delete()
      .eq('user_id', userId);
    if (error) {
      this.logger.warn(
        `Order ${orderId} placed but cart clear failed: ${error.message}`,
      );
    }
  }

  /**
   * Record an order taken outside the website (Admin > Manual Receipt).
   * The admin's agreed prices, delivery charge and discount are stored as
   * given; everything else matches a website order: the customer is the
   * phone number's guest account, stock is taken in the same transaction and
   * the order starts as pending for the normal review and delivery flow.
   */
  async createManualOrder(dto: ManualOrderDto, actorId: string) {
    const productIds = [...new Set(dto.items.map((i) => i.product_id))];
    const { data: products, error: prodError } = await this.supabase
      .from('products')
      .select('id, name, price, images, stock_quantity, stock, sizes, colors')
      .in('id', productIds)
      .is('archived_at', null);

    if (prodError)
      throw new InternalServerErrorException('Failed to verify products');
    if (!products || products.length !== productIds.length) {
      throw new BadRequestException(
        'One or more products are no longer in the shop',
      );
    }

    const productMap = new Map(products.map((p) => [p.id as string, p]));
    this.assertCheckoutStock(dto.items, productMap);
    const variants = this.resolveVariants(
      dto.items.map((item) => ({
        ...item,
        product: productMap.get(item.product_id),
      })),
    );

    const totals = manualOrderTotals(dto);
    const customerId = await this.findOrCreateGuestCustomer(
      dto.customer.phone,
      dto.customer.name,
    );

    const items: OrderItemSnapshot[] = dto.items.map((item, index) => {
      const product = productMap.get(item.product_id)!;
      return {
        product_id: item.product_id,
        product_name: product.name as string,
        product_image: variantImage(product, variants[index].color),
        price: roundMoney(item.unit_price),
        original_price: Number(product.price) || 0,
        quantity: item.quantity,
        selected_size: variants[index].size,
        selected_color: variants[index].color,
      };
    });

    const address = withOrderNote(
      {
        firstName: dto.customer.name,
        lastName: '',
        phone: dto.customer.phone,
        address:
          dto.customer.address || (dto.area === 'pickup' ? 'Store pickup' : ''),
        city: MANUAL_AREA_LABELS[dto.area],
        manual_order: {
          source: dto.source,
          area: dto.area,
          receipt_number: dto.receipt_number || null,
          advance: totals.advance,
          created_by: actorId,
        },
      },
      dto.note,
    );

    const { idempotency_key: idempotencyKey, ...request } = dto;
    const { orderId } = await this.submitOrder({
      userId: customerId,
      idempotencyKey,
      requestHash: createHash('sha256')
        .update(JSON.stringify(request))
        .digest('hex'),
      order: {
        subtotal: totals.subtotal,
        shipping_cost: totals.shipping,
        tax: 0,
        total: totals.total,
        shipping_address: address,
        payment_method: 'cod',
        // The column only knows the two courier zones; pickup is recorded
        // in manual_order.area and costs what the admin entered.
        delivery_zone:
          dto.area === 'outside' ? 'outside_dhaka' : 'inside_dhaka',
        original_subtotal: totals.itemsTotal,
        combo_discount: 0,
        // Shown as "Discount" for orders without a coupon code.
        coupon_discount: totals.discount,
        discount_total: totals.discount,
        coupon_code: null,
        applied_combos: [],
        coupon_max_redemptions: null,
        coupon_per_customer_limit: null,
      },
      items,
    });

    const { data, error } = await this.supabase
      .from('orders')
      .select(
        '*, order_items(id,order_id,product_id,product_name,product_image,price,quantity,selected_size,selected_color,created_at)',
      )
      .eq('id', orderId)
      .single();
    if (error || !data)
      throw new InternalServerErrorException(
        'Order saved but could not be read',
      );
    return data;
  }

  async findByUser(userId: string, page = 1, limit = 10) {
    const from = (page - 1) * limit;
    const { data, error, count } = await this.supabase
      .from('orders')
      .select(
        '*, order_items(id,order_id,product_id,product_name,product_image,price,quantity,selected_size,selected_color,created_at)',
        { count: 'exact' },
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(from, from + limit - 1);

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return {
      data: data || [],
      meta: {
        total: count || 0,
        page,
        limit,
        totalPages: Math.ceil((count || 0) / limit),
      },
    };
  }

  async findById(id: string, userId: string) {
    const { data, error } = await this.supabase
      .from('orders')
      .select(
        '*, order_items(id,order_id,product_id,product_name,product_image,price,quantity,selected_size,selected_color,created_at)',
      )
      .eq('id', id)
      .eq('user_id', userId)
      .single();

    if (error || !data) throw new NotFoundException('Order not found');
    return data;
  }

  async create(userId: string, dto: CreateOrderDto) {
    const { data: cartItems, error: cartError } = await this.supabase
      .from('cart_items')
      .select(
        '*, products(id, name, price, images, stock_quantity, stock, sizes, colors)',
      )
      .eq('user_id', userId)
      .is('products.archived_at', null);

    if (cartError)
      throw new InternalServerErrorException('Failed to verify products');
    if (!cartItems || cartItems.length === 0) {
      throw new BadRequestException('Cart is empty');
    }
    if (cartItems.some((item) => !item.products)) {
      throw new BadRequestException('One or more products are invalid');
    }

    const prices = await this.offers.prices();
    for (const item of cartItems) {
      if (item.products)
        item.products.price = Math.min(
          item.products.price,
          prices.get(item.products.id) ?? item.products.price,
        );
    }
    this.assertCartStock(cartItems);
    const variants = this.resolveVariants(
      cartItems.map((item) => ({ ...item, product: item.products })),
    );

    const promotion = await this.promotions.apply(
      cartItems.map((item) => ({
        product_id: item.product_id,
        price: item.products?.price || 0,
        quantity: item.quantity,
      })),
      dto.coupon_code,
      userId,
    );

    const { orderId, replayed } = await this.placeOrder({
      userId,
      dto,
      promotion,
      items: promotion.priced_lines.map((priced) => {
        const item = cartItems[priced.line_index];
        return {
          product_id: item.product_id,
          product_name: item.products?.name || '',
          product_image: item.products
            ? variantImage(item.products, variants[priced.line_index].color)
            : null,
          price: priced.price,
          original_price: item.products?.price || 0,
          quantity: priced.quantity,
          selected_size: variants[priced.line_index].size,
          selected_color: variants[priced.line_index].color,
        };
      }),
    });

    if (!replayed) await this.clearCart(userId, orderId);
    return this.findById(orderId, userId);
  }

  /**
   * Checkout without an account. The order is filed under a hidden customer
   * profile for the phone number (see guest-customer.ts) and then placed
   * through the normal checkout path, so pricing, stock, coupons and
   * idempotency rules are identical to a signed-in checkout.
   */
  async guestCheckout(dto: CheckoutOrderDto) {
    const { firstName, lastName, phone } = dto.shipping_address;
    const name = `${firstName} ${lastName}`.trim();
    const userId = await this.findOrCreateGuestCustomer(phone, name);
    const order = await this.checkout(userId, dto);
    return { ...order, guest: true };
  }

  private async findOrCreateGuestCustomer(
    phone: string,
    name: string,
  ): Promise<string> {
    const email = guestEmailFor(phone);
    const existing = await this.supabase
      .from('profiles')
      .select('id')
      .eq('email', email)
      .maybeSingle();
    if (existing.data?.id) {
      return this.assertGuestAccount(existing.data.id as string);
    }

    const created = await this.supabase.auth.admin.createUser({
      email,
      // Never shown to anyone: guests do not sign in to this account.
      password: randomBytes(32).toString('base64url'),
      email_confirm: true,
      user_metadata: { guest: true, name },
    });
    if (created.error || !created.data.user) {
      // Two guest checkouts for the same phone raced; use the winner.
      const retry = await this.supabase
        .from('profiles')
        .select('id')
        .eq('email', email)
        .maybeSingle();
      if (retry.data?.id)
        return this.assertGuestAccount(retry.data.id as string);
      this.logger.error(
        `Guest customer create failed: ${created.error?.message ?? 'no user'}`,
      );
      throw new InternalServerErrorException('Could not place the order');
    }

    const userId = created.data.user.id;
    const { error } = await this.supabase
      .from('profiles')
      .upsert(
        { id: userId, name: name || phone, email, phone, role: 'customer' },
        { onConflict: 'id' },
      );
    if (error) {
      this.logger.error(`Guest profile create failed: ${error.message}`);
      await this.supabase.auth.admin.deleteUser(userId);
      throw new InternalServerErrorException('Could not place the order');
    }
    return userId;
  }

  /**
   * Only file a guest order under an account this code created. If someone
   * ever managed to own the synthetic address, the order must not land in
   * an account they can sign in to and read.
   */
  private async assertGuestAccount(userId: string): Promise<string> {
    const { data, error } = await this.supabase.auth.admin.getUserById(userId);
    if (error || data.user?.user_metadata?.guest !== true) {
      this.logger.error(`Guest email owned by a non-guest account: ${userId}`);
      throw new InternalServerErrorException('Could not place the order');
    }
    return userId;
  }

  async checkout(userId: string, dto: CheckoutOrderDto) {
    const productIds = dto.items.map((i) => i.product_id);
    const { data: products, error: prodError } = await this.supabase
      .from('products')
      .select('id, name, price, images, stock_quantity, stock, sizes, colors')
      .in('id', productIds)
      .is('archived_at', null);

    if (prodError)
      throw new InternalServerErrorException('Failed to verify products');
    if (!products || products.length !== new Set(productIds).size) {
      throw new BadRequestException('One or more products are invalid');
    }

    const pricedProducts = await this.offers.priceProducts(products);
    const productMap = new Map(pricedProducts.map((p) => [p.id, p]));
    this.assertCheckoutStock(dto.items, productMap);
    const variants = this.resolveVariants(
      dto.items.map((item) => ({
        ...item,
        product: productMap.get(item.product_id),
      })),
    );

    const promotion = await this.promotions.apply(
      dto.items.map((item) => ({
        product_id: item.product_id,
        price: productMap.get(item.product_id)!.price,
        quantity: item.quantity,
      })),
      dto.coupon_code,
      userId,
    );

    const { orderId, replayed } = await this.placeOrder({
      userId,
      dto,
      promotion,
      items: promotion.priced_lines.map((priced) => {
        const item = dto.items[priced.line_index];
        const product = productMap.get(item.product_id)!;
        return {
          product_id: item.product_id,
          product_name: product.name,
          product_image: variantImage(
            product,
            variants[priced.line_index].color,
          ),
          price: priced.price,
          original_price: product.price,
          quantity: priced.quantity,
          selected_size: variants[priced.line_index].size,
          selected_color: variants[priced.line_index].color,
        };
      }),
    });

    if (!replayed) {
      await this.supabase
        .from('profiles')
        .update({ shipping_address: dto.shipping_address })
        .eq('id', userId);
      // The client clears its own cart too; the server copy is best effort.
      await this.clearCart(userId, orderId);
    }

    return this.findById(orderId, userId);
  }

  async cancelOrder(orderId: string, userId: string) {
    const { data: order, error: findError } = await this.supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .eq('user_id', userId)
      .single();

    if (findError || !order) throw new NotFoundException('Order not found');
    if (!canTransitionOrder(order.status, 'cancelled', 'customer'))
      throw new BadRequestException('Only pending orders can be cancelled');

    // Conditional on still being pending: if an admin confirmed or shipped
    // the order since it was read, no row matches and nothing is cancelled.
    // Restock is handled by the DB trigger restock_on_cancel.
    const { data, error } = await this.supabase
      .from('orders')
      .update({ status: 'cancelled' })
      .eq('id', orderId)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select()
      .maybeSingle();

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    if (!data)
      throw new ConflictException(
        'This order is already being processed and can no longer be cancelled.',
      );
    return data;
  }

  private assertCartStock(
    cartItems: Array<{
      quantity: number;
      products?: {
        id?: string;
        name?: string;
        stock_quantity?: number | null;
        stock?: string;
      } | null;
    }>,
  ) {
    for (const item of cartItems) {
      const stockQty = availableStock(
        item.products?.stock_quantity,
        item.products?.stock,
      );
      const name = item.products?.name || 'Product';
      if (stockQty < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for "${name}". Available: ${stockQty}, requested: ${item.quantity}`,
        );
      }
    }
  }

  private assertCheckoutStock(
    items: Array<{ product_id: string; quantity: number }>,
    productMap: Map<
      string,
      {
        id: string;
        name: string;
        stock_quantity: number | null;
        stock?: string;
      }
    >,
  ) {
    const qtyByProduct = new Map<string, number>();
    for (const item of items) {
      qtyByProduct.set(
        item.product_id,
        (qtyByProduct.get(item.product_id) || 0) + item.quantity,
      );
    }

    for (const [productId, requested] of qtyByProduct) {
      const product = productMap.get(productId)!;
      const stockQty = availableStock(product.stock_quantity, product.stock);
      if (stockQty < requested) {
        throw new BadRequestException(
          `Insufficient stock for "${product.name}". Available: ${stockQty}, requested: ${requested}`,
        );
      }
    }
  }
}
