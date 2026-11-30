import {
  Injectable,
  NotFoundException,
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { CreateProductDto } from './dto/create-product.dto.js';
import type { UpdateProductDto } from './dto/update-product.dto.js';
import type { QueryProductsDto } from './dto/query-products.dto.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import { CategoriesService } from '../categories/categories.service.js';
import { CacheStore } from '../../common/cache/cache-store.js';
import { OffersService } from '../offers/offers.service.js';
import { applySalePrice } from '../offers/offer-pricing.js';
import {
  deriveStockStatus,
  resolveStockQuantity,
} from '../../common/utils/commerce.js';

/** Columns needed for list/grid cards — excludes heavy description text. */
const PRODUCT_LIST_SELECT =
  'id, slug, name, price, original_price, images, rating, review_count, stock, stock_quantity, tags, sizes, colors, is_new, is_featured, created_at, category_id, categories(name, slug)';

const PRODUCT_DETAIL_SELECT = `${PRODUCT_LIST_SELECT}, description, updated_at`;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);
  private supabase = createSupabaseAdminClient();

  constructor(
    private readonly categoriesService: CategoriesService,
    private readonly cacheStore: CacheStore,
    private readonly offers: OffersService,
  ) {}

  async findAll(query: QueryProductsDto) {
    const {
      search,
      category,
      categories,
      priceMin,
      priceMax,
      minRating,
      sort = 'popular',
      page = 1,
      limit = 12,
    } = query;

    // Resolve one or more category slugs to category ids (children included)
    // so the filter happens server-side. This keeps pagination and totals
    // correct for multi-category selection — the client must never fetch a
    // single page of the whole catalog and filter locally (that silently
    // truncates results and breaks page counts).
    let resolvedCategoryIds: string[] | null = null;
    const slugs = categories?.length ? categories : category ? [category] : [];
    if (slugs.length > 0) {
      const ids = new Set<string>();
      for (const slug of slugs) {
        const { data: cat } = await this.supabase
          .from('categories')
          .select('id')
          .eq('slug', slug)
          .maybeSingle();

        if (cat) {
          ids.add(cat.id);
          const childIds = await this.categoriesService.getChildIds(cat.id);
          childIds.forEach((childId) => ids.add(childId));
        }
      }
      resolvedCategoryIds = [...ids];
    }

    if (slugs.length > 0 && !resolvedCategoryIds?.length) {
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    // Split offered products from regular products so filtering, sorting and
    // pagination use effective prices without loading the entire catalog.
    const prices = await this.offers.prices();
    if (query.onSale && prices.size === 0) {
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }
    const makeQuery = (filterPrice: boolean) => {
      let dbQuery = this.supabase
        .from('products')
        .select(PRODUCT_LIST_SELECT, { count: 'exact' })
        .is('archived_at', null);
      if (resolvedCategoryIds?.length)
        dbQuery = dbQuery.in('category_id', resolvedCategoryIds);
      if (query.onSale) dbQuery = dbQuery.in('id', [...prices.keys()]);
      if (search) {
        // Only plain words, spaces and hyphens survive. Everything else
        // is stripped so the user-supplied term can never smuggle an
        // operator (and, or, NOT, =, etc.) into the PostgREST filter.
        const sanitized = search
          .replace(/[^\p{L}\p{N}\s-]/gu, '')
          .trim()
          .slice(0, 120);
        const searchTerm = `%${sanitized}%`;
        dbQuery = dbQuery.or(
          `name.ilike.${searchTerm},description.ilike.${searchTerm},tags.cs.{${sanitized}}`,
        );
      }

      if (filterPrice && priceMin !== undefined)
        dbQuery = dbQuery.gte('price', priceMin);
      if (filterPrice && priceMax !== undefined)
        dbQuery = dbQuery.lte('price', priceMax);
      if (minRating !== undefined) dbQuery = dbQuery.gte('rating', minRating);

      if (query.ids && query.ids.length > 0) {
        dbQuery = dbQuery.in('id', query.ids);
      }

      return dbQuery;
    };
    const sortColumn =
      sort === 'newest'
        ? 'created_at'
        : sort.startsWith('price-')
          ? 'price'
          : sort === 'rating'
            ? 'rating'
            : 'review_count';
    const ascending = sort === 'price-asc';
    // The default ("popular") order leads with featured products, so the
    // shop opens on the lines the store is focusing on (is_featured is set
    // in admin); everything else follows by popularity.
    const featuredFirst = sort === 'popular';
    const ordered = (dbQuery: ReturnType<typeof makeQuery>) =>
      (featuredFirst
        ? dbQuery.order('is_featured', { ascending: false, nullsFirst: false })
        : dbQuery
      )
        .order(sortColumn, { ascending, nullsFirst: false })
        .order('id', { ascending: true });
    const from = (page - 1) * limit;
    if (prices.size > 0) {
      const ids = [...prices.keys()];
      const baseStart = Math.max(0, from - ids.length);
      const [regular, offered] = await Promise.all([
        ordered(makeQuery(true).not('id', 'in', `(${ids.join(',')})`)).range(
          baseStart,
          from + limit - 1,
        ),
        makeQuery(false).in('id', ids).range(0, 199),
      ]);
      if (regular.error || offered.error)
        throw new InternalServerErrorException('Failed to load products');
      const saleProducts = (offered.data ?? [])
        .map((product) => applySalePrice(product, prices))
        .filter(
          (product) => !query.onSale || product.price < product.base_price,
        )
        .filter(
          (product) =>
            (priceMin === undefined || product.price >= priceMin) &&
            (priceMax === undefined || product.price <= priceMax),
        );
      const merged = [
        ...(regular.data ?? []).map((product) =>
          applySalePrice(product, prices),
        ),
        ...saleProducts,
      ];
      merged.sort((a, b) => {
        if (featuredFirst && Boolean(a.is_featured) !== Boolean(b.is_featured))
          return a.is_featured ? -1 : 1;
        const av = a[sortColumn];
        const bv = b[sortColumn];
        if (av == null && bv != null) return 1;
        if (bv == null && av != null) return -1;
        const comparison = av! < bv! ? -1 : av! > bv! ? 1 : 0;
        return (
          (ascending ? comparison : -comparison) || a.id.localeCompare(b.id)
        );
      });
      const total = (regular.count ?? 0) + saleProducts.length;
      return {
        data: merged.slice(from - baseStart, from - baseStart + limit),
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    }
    const { data, error, count } = await ordered(makeQuery(true)).range(
      from,
      from + limit - 1,
    );
    if (error)
      throw new InternalServerErrorException('Failed to load products');
    return {
      data: (data ?? []).map((product) => applySalePrice(product, prices)),
      meta: {
        total: count || 0,
        page,
        limit,
        totalPages: count ? Math.ceil(count / limit) : 0,
      },
    };
  }

  async findBySlug(slug: string) {
    const { data, error } = await this.supabase
      .from('products')
      .select(PRODUCT_DETAIL_SELECT)
      .eq('slug', slug)
      .is('archived_at', null)
      .single();

    if (error || !data) throw new NotFoundException('Product not found');
    return (await this.offers.priceProducts([data]))[0];
  }

  async findByCategory(categorySlug: string, query: QueryProductsDto) {
    return this.findAll({ ...query, category: categorySlug });
  }

  async getFeatured() {
    const { data, error } = await this.supabase
      .from('products')
      .select(PRODUCT_LIST_SELECT)
      .eq('is_featured', true)
      .is('archived_at', null)
      .order('rating', { ascending: false })
      .limit(8);

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return this.offers.priceProducts(data || []);
  }

  async getRelated(productId: string, categoryId: string, limit = 4) {
    const { data, error } = await this.supabase
      .from('products')
      .select(PRODUCT_LIST_SELECT)
      .eq('category_id', categoryId)
      .neq('id', productId)
      .is('archived_at', null)
      .order('rating', { ascending: false })
      .limit(limit);

    if (error)
      throw new InternalServerErrorException('An internal error occurred');
    return this.offers.priceProducts(data || []);
  }

  /** Resolve related products without loading the full product payload. */
  async getRelatedBySlug(slug: string, limit = 4) {
    const { data: product, error } = await this.supabase
      .from('products')
      .select('id, category_id')
      .eq('slug', slug)
      .is('archived_at', null)
      .single();

    if (error || !product) throw new NotFoundException('Product not found');
    return this.getRelated(product.id, product.category_id, limit);
  }

  async getStockStats() {
    // PostgREST rejects aggregates such as `count(*)` unless they are enabled
    // on the server (PGRST123), so count each status with a head request.
    const statuses = ['in-stock', 'low-stock', 'out-of-stock'] as const;
    const results = await Promise.all(
      statuses.map((stock) =>
        this.supabase
          .from('products')
          .select('id', { count: 'exact', head: true })
          .eq('stock', stock)
          .is('archived_at', null),
      ),
    );

    if (results.some((result) => result.error))
      throw new InternalServerErrorException('An internal error occurred');

    const [inStock, lowStock, outOfStock] = results.map(
      (result) => result.count ?? 0,
    );

    return {
      total: inStock + lowStock + outOfStock,
      lowStock,
      outOfStock,
    };
  }

  async create(dto: CreateProductDto) {
    let slug = dto.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    const { data: existing } = await this.supabase
      .from('products')
      .select('id')
      .eq('slug', slug)
      .maybeSingle();

    if (existing) {
      const suffix = Date.now().toString(36);
      slug = `${slug}-${suffix}`;
    }

    const stock_quantity = resolveStockQuantity(
      dto.stock_quantity,
      dto.stock ?? 'in-stock',
    );
    const stock = deriveStockStatus(stock_quantity);

    const { data, error } = await this.supabase
      .from('products')
      .insert({ ...dto, slug, stock_quantity, stock })
      .select()
      .single();

    if (error) {
      this.logger.error(
        `Product create failed: ${error.message} (${error.code})`,
      );
      throw new InternalServerErrorException('An internal error occurred');
    }

    this.invalidateProductCaches();
    return data;
  }

  async update(id: string, dto: UpdateProductDto) {
    const updatedData: Record<string, any> = { ...dto };

    // The admin form sends the name on every save. Only a real rename gets a
    // new slug: regenerating it on each save broke shared product links.
    const { data: current } = dto.name
      ? await this.supabase
          .from('products')
          .select('name')
          .eq('id', id)
          .maybeSingle()
      : { data: null };
    if (dto.name && dto.name.trim() !== current?.name?.trim()) {
      let newSlug = dto.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');

      const { data: existingSlug } = await this.supabase
        .from('products')
        .select('id')
        .eq('slug', newSlug)
        .neq('id', id)
        .maybeSingle();

      if (existingSlug) {
        const suffix = Date.now().toString(36);
        newSlug = `${newSlug}-${suffix}`;
      }

      updatedData.slug = newSlug;
    }

    if (dto.stock_quantity !== undefined) {
      updatedData.stock_quantity = dto.stock_quantity;
      updatedData.stock = deriveStockStatus(dto.stock_quantity);
    } else if (dto.stock !== undefined) {
      // Legacy label-only update (older admin form). Resending the label the
      // product already has must not touch the real count; only an actual
      // label change falls back to a nominal quantity for that level.
      const { data: current } = await this.supabase
        .from('products')
        .select('stock_quantity')
        .eq('id', id)
        .single();
      const currentQty = Math.max(0, Math.floor(current?.stock_quantity ?? 0));
      delete updatedData.stock;
      if (deriveStockStatus(currentQty) !== dto.stock) {
        updatedData.stock_quantity = resolveStockQuantity(undefined, dto.stock);
        updatedData.stock = dto.stock;
      }
    }

    const { data, error } = await this.supabase
      .from('products')
      .update(updatedData)
      .eq('id', id)
      .select()
      .single();

    if (error?.code === '23514') throw new BadRequestException(error.message);
    if (error) throw new NotFoundException('Product not found');

    this.invalidateProductCaches();
    return data;
  }

  /**
   * Delete a product, or archive it when it can't be deleted.
   *
   * order_items, stock_movements and inventory_variants reference products
   * (RESTRICT), so a product that was ever sold or had its stock adjusted
   * can't be removed without destroying order and stock history. Those are
   * archived instead: hidden from the shop, carts and checkout, kept for
   * orders. Customers' cart rows never block removal; they are cleared.
   */
  async remove(id: string) {
    const { data: product, error: findError } = await this.supabase
      .from('products')
      .select('id, name')
      .eq('id', id)
      .is('archived_at', null)
      .maybeSingle();
    if (findError) {
      this.logger.error(`Product lookup failed ${id}: ${findError.message}`);
      throw new InternalServerErrorException('Failed to delete product');
    }
    if (!product) throw new NotFoundException('Product not found');

    const [orders, movements] = await Promise.all([
      this.supabase
        .from('order_items')
        .select('id', { count: 'exact', head: true })
        .eq('product_id', id),
      // Every product gets an 'opening_balance' movement when it is created
      // (ledger_product_change trigger); only later movements are history.
      this.supabase
        .from('stock_movements')
        .select('id', { count: 'exact', head: true })
        .eq('product_id', id)
        .neq('reason', 'opening_balance'),
    ]);
    if (orders.error || movements.error) {
      this.logger.error(
        `Product history check failed ${id}: ${(orders.error ?? movements.error)?.message}`,
      );
      throw new InternalServerErrorException('Failed to delete product');
    }

    const { error: cartError } = await this.supabase
      .from('cart_items')
      .delete()
      .eq('product_id', id);
    if (cartError) {
      this.logger.error(`Cart cleanup failed ${id}: ${cartError.message}`);
      throw new InternalServerErrorException('Failed to delete product');
    }

    if ((orders.count ?? 0) > 0 || (movements.count ?? 0) > 0) {
      return this.archive(id, product.name);
    }

    // No sales and no real stock changes: remove the opening-balance ledger
    // row and any variants, then the product itself.
    await this.supabase.from('stock_movements').delete().eq('product_id', id);
    await this.supabase
      .from('inventory_variants')
      .delete()
      .eq('product_id', id);
    const { error } = await this.supabase
      .from('products')
      .delete()
      .eq('id', id);
    if (error) {
      // Another table still points at it: archive rather than fail.
      if (error.code === '23503') return this.archive(id, product.name);
      this.logger.error(`Failed to delete product ${id}: ${error.message}`);
      throw new InternalServerErrorException('Failed to delete product');
    }

    this.invalidateProductCaches();
    return { message: 'Product deleted successfully', archived: false };
  }

  private async archive(id: string, name: string) {
    const { error } = await this.supabase
      .from('products')
      .update({ archived_at: new Date().toISOString(), is_featured: false })
      .eq('id', id);
    if (error) {
      this.logger.error(`Failed to archive product ${id}: ${error.message}`);
      throw new InternalServerErrorException('Failed to delete product');
    }
    this.invalidateProductCaches();
    return {
      message: `"${name}" has order or stock history, so it was archived: removed from the shop and admin lists, kept on past orders.`,
      archived: true,
    };
  }

  private invalidateProductCaches(): void {
    this.cacheStore.deleteByPrefix('GET:/products');
    this.cacheStore.deleteByPrefix('GET:/categories');
  }
}
