import { AdminService } from './admin.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

interface Call {
  table: string;
  columns: string;
  head: boolean;
}

/**
 * Every query resolves with the rows/count given for its table, and every
 * select is recorded so the tests can assert what was asked for.
 */
function mockSupabase(
  rows: Record<string, unknown[]>,
  counts: Record<string, number>,
) {
  const calls: Call[] = [];
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const method of ['eq', 'gte', 'lte', 'in', 'is', 'order', 'limit']) {
      chain[method] = () => chain;
    }
    chain.select = (columns: string, opts?: { head?: boolean }) => {
      calls.push({ table, columns, head: Boolean(opts?.head) });
      return chain;
    };
    chain.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve(
        resolve({
          data: rows[table] ?? [],
          error: null,
          count: counts[table] ?? 0,
        }),
      );
    return chain;
  };
  jest.mocked(createSupabaseAdminClient).mockReturnValue({ from } as never);
  return calls;
}

describe('admin dashboard queries', () => {
  it('sums paid order totals without a PostgREST aggregate', async () => {
    const calls = mockSupabase(
      { orders: [{ total: 100 }, { total: '250.5' }, { total: null }] },
      {},
    );

    const result = await new AdminService().getDashboardStats();

    expect(result.stats.totalRevenue).toBe(350.5);
    // Hosted PostgREST rejects aggregates (PGRST123).
    expect(calls.some((c) => c.columns.includes('.sum()'))).toBe(false);
  });

  it('gets sidebar badges from three head-only counts', async () => {
    const calls = mockSupabase(
      {},
      { orders: 4, contact_messages: 2, bug_reports: 1 },
    );

    const badges = await new AdminService().getBadgeCounts();

    expect(badges).toEqual({
      pendingOrders: 4,
      unreadMessages: 2,
      pendingBugs: 1,
    });
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.head)).toBe(true);
  });
});
