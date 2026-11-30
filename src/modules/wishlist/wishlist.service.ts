import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { AddWishlistDto, MergeWishlistDto } from './dto/wishlist.dto.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import { OffersService } from '../offers/offers.service.js';
import { applySalePrice, type PricedProduct } from '../offers/offer-pricing.js';

@Injectable()
export class WishlistService {
  private supabase = createSupabaseAdminClient();
  constructor(private readonly offers: OffersService) {}

  async findByUser(userId: string) {
    const { data, error } = await this.supabase
      .from('wishlists')
      .select(
        'id, user_id, product_id, created_at, products(id, name, slug, price, images, category_id, stock, original_price, rating, review_count, is_new, categories(name, slug))',
      )
      .eq('user_id', userId)
      .is('products.archived_at', null)
      .order('created_at', { ascending: false });

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    const prices = await this.offers.prices();
    return (data || [])
      .filter((item) => item.products)
      .map((item) => ({
        ...item,
        products: applySalePrice(
          item.products as unknown as PricedProduct,
          prices,
        ),
      }));
  }

  async addItem(userId: string, dto: AddWishlistDto) {
    const { data: product, error: productError } = await this.supabase
      .from('products')
      .select('id')
      .eq('id', dto.product_id)
      .is('archived_at', null)
      .maybeSingle();

    if (productError)
      throw new InternalServerErrorException('An internal error occurred');
    if (!product) throw new NotFoundException('Product not found');

    const { data: existing } = await this.supabase
      .from('wishlists')
      .select('id')
      .eq('user_id', userId)
      .eq('product_id', dto.product_id)
      .maybeSingle();

    if (existing) return { message: 'Product already in wishlist' };

    const { data, error } = await this.supabase
      .from('wishlists')
      .insert({ user_id: userId, product_id: dto.product_id })
      .select()
      .single();

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return data;
  }

  async removeItem(userId: string, productId: string) {
    const { error } = await this.supabase
      .from('wishlists')
      .delete()
      .eq('user_id', userId)
      .eq('product_id', productId);

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return { message: 'Removed from wishlist' };
  }

  async checkItem(userId: string, productId: string) {
    const { data, error } = await this.supabase
      .from('wishlists')
      .select('id')
      .eq('user_id', userId)
      .eq('product_id', productId)
      .maybeSingle();

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return { isInWishlist: !!data };
  }

  /**
   * Merge guest wishlist product IDs into the authenticated user's wishlist.
   * Existing product rows are skipped (idempotent). Uses a single query to
   * fetch existing rows, then one batched insert for the new ones.
   */
  async mergeItems(userId: string, dto: MergeWishlistDto) {
    const uniqueIds = [...new Set(dto.product_ids)];
    if (uniqueIds.length === 0) {
      const items = await this.findByUser(userId);
      return { items, added_count: 0, total: items.length };
    }

    const { data: existingRows } = await this.supabase
      .from('wishlists')
      .select('product_id')
      .eq('user_id', userId)
      .in('product_id', uniqueIds);

    const existingSet = new Set(
      (existingRows ?? []).map((row) => row.product_id),
    );

    const newIds = uniqueIds.filter((id) => !existingSet.has(id));

    let addedCount = 0;
    if (newIds.length > 0) {
      const { data: activeProducts, error: activeError } = await this.supabase
        .from('products')
        .select('id')
        .in('id', newIds)
        .is('archived_at', null);
      if (activeError)
        throw new InternalServerErrorException('An internal error occurred');

      const activeIds = (activeProducts ?? []).map((row) => row.id);
      if (activeIds.length > 0) {
        const { error } = await this.supabase
          .from('wishlists')
          .insert(
            activeIds.map((product_id) => ({ user_id: userId, product_id })),
          );
        if (error)
          throw new InternalServerErrorException('An internal error occurred');
        addedCount = activeIds.length;
      }
    }

    const items = await this.findByUser(userId);
    return {
      items,
      added_count: addedCount,
      total: items.length,
    };
  }
}
