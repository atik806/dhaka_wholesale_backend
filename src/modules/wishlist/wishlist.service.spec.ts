import { NotFoundException } from '@nestjs/common';
import { WishlistService } from './wishlist.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import type { OffersService } from '../offers/offers.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

describe('WishlistService with archived products', () => {
  const activeId = '00000000-0000-4000-8000-000000000001';
  const archivedId = '00000000-0000-4000-8000-000000000002';

  it('rejects adding an archived product without hitting the database insert', async () => {
    const insert = jest.fn();
    jest.mocked(createSupabaseAdminClient).mockReturnValue({
      from: (table: string) => {
        if (table === 'products') {
          const chain = {
            select: () => chain,
            eq: () => chain,
            is: () => chain,
            maybeSingle: async () => ({ data: null, error: null }),
          };
          return chain;
        }
        return { insert };
      },
    } as never);

    const service = new WishlistService({
      prices: async () => new Map(),
    } as unknown as OffersService);

    await expect(
      service.addItem('user-1', { product_id: archivedId }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(insert).not.toHaveBeenCalled();
  });

  it('skips archived guest wishlist items during login merge and omits null products on read', async () => {
    const inserted: unknown[] = [];
    jest.mocked(createSupabaseAdminClient).mockReturnValue({
      from: (table: string) => {
        if (table === 'products') {
          return {
            select: () => ({
              in: () => ({
                is: async () => ({ data: [{ id: activeId }], error: null }),
              }),
            }),
          };
        }
        if (table === 'wishlists') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({ data: [], error: null }),
                is: () => ({
                  order: async () => ({
                    data: [
                      {
                        id: 'w1',
                        user_id: 'user-1',
                        product_id: activeId,
                        products: { id: activeId, price: 100 },
                      },
                      {
                        id: 'w2',
                        user_id: 'user-1',
                        product_id: archivedId,
                        products: null,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
            insert: async (rows: unknown[]) => {
              inserted.push(...rows);
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as never);

    const service = new WishlistService({
      prices: async () => new Map(),
    } as unknown as OffersService);

    const merged = await service.mergeItems('user-1', {
      product_ids: [activeId, archivedId],
    });

    expect(inserted).toEqual([{ user_id: 'user-1', product_id: activeId }]);
    expect(merged.added_count).toBe(1);
    expect(merged.total).toBe(1);
    expect(merged.items.map((item) => item.product_id)).toEqual([activeId]);
  });
});
