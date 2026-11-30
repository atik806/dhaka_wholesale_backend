import { NotFoundException } from '@nestjs/common';
import { ProductsService } from './products.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import type { CategoriesService } from '../categories/categories.service.js';
import type { CacheStore } from '../../common/cache/cache-store.js';
import type { OffersService } from '../offers/offers.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

const id = '00000000-0000-4000-8000-000000000001';

/**
 * Fake Supabase: `products` lookup, head counts for order_items and
 * stock_movements, and a log of every delete/update per table.
 */
function setup(opts: {
  exists?: boolean;
  orders?: number;
  movements?: number;
  deleteError?: { code: string; message: string } | null;
}) {
  const log: string[] = [];
  const result = (data: unknown, extra: Record<string, unknown> = {}) =>
    Promise.resolve({ data, error: null, ...extra });
  jest.mocked(createSupabaseAdminClient).mockReturnValue({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      let mode = 'select';
      let head = false;
      chain.select = (_c: string, o?: { head?: boolean }) => {
        head = !!o?.head;
        return chain;
      };
      chain.neq = () => chain;
      chain.eq = () => {
        if (mode === 'delete') {
          log.push(`delete ${table}`);
          return Promise.resolve({
            error: table === 'products' ? (opts.deleteError ?? null) : null,
          });
        }
        if (mode === 'update') {
          log.push(`archive ${table}`);
          return Promise.resolve({ error: null });
        }
        if (head) {
          const count =
            table === 'order_items'
              ? (opts.orders ?? 0)
              : table === 'stock_movements'
                ? (opts.movements ?? 0)
                : 0;
          const done = result(null, { count });
          // Head counts may be narrowed further (.neq) before awaiting.
          return { neq: () => done, then: done.then.bind(done) };
        }
        return chain;
      };
      chain.is = () => chain;
      chain.maybeSingle = () =>
        result(opts.exists === false ? null : { id, name: 'Claw Clip' });
      chain.delete = () => {
        mode = 'delete';
        return chain;
      };
      chain.update = () => {
        mode = 'update';
        return chain;
      };
      return chain;
    },
  } as never);
  const cache = { deleteByPrefix: jest.fn() } as unknown as CacheStore;
  const service = new ProductsService(
    {} as CategoriesService,
    cache,
    {} as OffersService,
  );
  return { service, log };
}

describe('deleting a product', () => {
  it('deletes a product with no sales or stock history, clearing carts first', async () => {
    const { service, log } = setup({});
    await expect(service.remove(id)).resolves.toMatchObject({
      archived: false,
    });
    expect(log).toEqual([
      'delete cart_items',
      'delete stock_movements',
      'delete inventory_variants',
      'delete products',
    ]);
  });

  it.each([
    ['sold', { orders: 2 }],
    ['stock-adjusted', { movements: 5 }],
  ])('archives a %s product instead of failing', async (_label, counts) => {
    const { service, log } = setup(counts);
    const res = await service.remove(id);
    expect(res).toMatchObject({ archived: true });
    expect(res.message).toContain('archived');
    expect(log).toEqual(['delete cart_items', 'archive products']);
  });

  it('archives when another table still blocks the delete', async () => {
    const { service, log } = setup({
      deleteError: { code: '23503', message: 'fk' },
    });
    await expect(service.remove(id)).resolves.toMatchObject({ archived: true });
    expect(log).toContain('archive products');
  });

  it('reports an unknown or already archived product as not found', async () => {
    const { service } = setup({ exists: false });
    await expect(service.remove(id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
