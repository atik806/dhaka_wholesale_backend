import type { ExecutionContext } from '@nestjs/common';
import { isRead, readLimit, refreshTracker } from './client-ip.tracker';

const context = (method: string, path = '/api/products') =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ method, path }) }),
  }) as unknown as ExecutionContext;

describe('reads per minute', () => {
  it.each([
    '/api/products',
    '/api/products/featured',
    '/api/products/some-clip/related',
    '/api/categories',
    '/api/offers/combos',
    '/api/reviews/recent',
    '/api/site-settings/promo_banner',
    '/api/auth/profile',
  ])('lets shoppers behind one address read %s', (path) => {
    expect(readLimit(context('GET', path))).toBe(300);
  });

  it.each([
    '/api/orders',
    '/api/admin/orders',
    '/api/admin/products',
    '/api/internal/operations/reminders',
    '/api/productsx',
  ])('keeps %s at 60', (path) => {
    expect(readLimit(context('GET', path))).toBe(60);
  });

  it('counts only GET and HEAD as reads', () => {
    expect(['GET', 'HEAD'].every((m) => isRead(context(m)))).toBe(true);
    expect(
      ['POST', 'PUT', 'PATCH', 'DELETE'].some((m) => isRead(context(m))),
    ).toBe(false);
  });
});

describe('session refresh', () => {
  const cookie = JSON.stringify({ access_token: 'a', refresh_token: 'r' });
  const req = (cookies: object, body: object = {}) => ({
    ip: '1.2.3.4',
    headers: {},
    cookies,
    body,
  });

  it('counts visitors who are not signed in apart from customers', async () => {
    const guest = await refreshTracker(req({}));
    const customer = await refreshTracker(req({ dw_session: cookie }));
    expect(guest).toBe('1.2.3.4|guest');
    expect(customer).toBe('1.2.3.4');
    await expect(refreshTracker(req({}, { refresh_token: 'r' }))).resolves.toBe(
      customer,
    );
  });
});
