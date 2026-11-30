import {
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ProductsService } from './products.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import type { CategoriesService } from '../categories/categories.service.js';
import type { CacheStore } from '../../common/cache/cache-store.js';
import type { OffersService } from '../offers/offers.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

function setup(result: { data: unknown; error: unknown }) {
  const rpc = jest.fn().mockResolvedValue(result);
  jest.mocked(createSupabaseAdminClient).mockReturnValue({ rpc } as never);
  const cache = { deleteByPrefix: jest.fn() };
  const service = new ProductsService(
    {} as CategoriesService,
    cache as unknown as CacheStore,
    {} as OffersService,
  );
  return { service, rpc, cache };
}

describe('admin product removal', () => {
  it('uses one atomic archive operation and refreshes product/category caches', async () => {
    const result = {
      archived: true,
      message: 'Product removed; history preserved',
    };
    const { service, rpc, cache } = setup({ data: result, error: null });
    await expect(service.remove('product-id')).resolves.toEqual(result);
    expect(rpc).toHaveBeenCalledWith('archive_product', { p_id: 'product-id' });
    expect(cache.deleteByPrefix).toHaveBeenCalledWith('GET:/products');
    expect(cache.deleteByPrefix).toHaveBeenCalledWith('GET:/categories');
  });
  it('reports missing/already removed products without returning a false success', async () => {
    const { service } = setup({ data: null, error: null });
    await expect(service.remove('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('reports database errors and leaves caches unchanged', async () => {
    const { service, cache } = setup({
      data: null,
      error: { message: 'transaction failed' },
    });
    await expect(service.remove('product-id')).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(cache.deleteByPrefix).not.toHaveBeenCalled();
  });
});
