import type { ExecutionContext } from '@nestjs/common';
import {
  clientIpTracker,
  loginPeerTracker,
  skipLoginPeerLimit,
} from './client-ip.tracker';

const context = (method: string, path: string) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ method, path }) }),
  }) as unknown as ExecutionContext;

describe('rate-limit keys on Render', () => {
  const saved = { VERCEL: process.env.VERCEL, RENDER: process.env.RENDER };

  beforeEach(() => {
    delete process.env.VERCEL;
    process.env.RENDER = 'true';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('uses the shopper at the start of x-forwarded-for, not x-real-ip', async () => {
    const req = {
      ip: '10.0.0.1',
      headers: {
        'x-real-ip': '9.9.9.9',
        'x-forwarded-for': '1.2.3.4, 5.6.7.8',
      },
    };
    await expect(clientIpTracker(req)).resolves.toBe('1.2.3.4');
  });

  it('keys logins on the real peer and account whatever x-forwarded-for says', async () => {
    const req = (forged: string) => ({
      ip: '10.0.0.1',
      headers: { 'cf-connecting-ip': '5.6.7.8', 'x-forwarded-for': forged },
      body: { email: ' Admin@Example.com ' },
    });
    await expect(loginPeerTracker(req('1.1.1.1'))).resolves.toBe(
      '5.6.7.8|admin@example.com',
    );
    await expect(loginPeerTracker(req('2.2.2.2'))).resolves.toBe(
      '5.6.7.8|admin@example.com',
    );
  });

  it('applies the login limit only to password logins on Render', () => {
    expect(skipLoginPeerLimit(context('POST', '/api/auth/admin-login'))).toBe(
      false,
    );
    expect(skipLoginPeerLimit(context('POST', '/api/auth/login'))).toBe(false);
    expect(skipLoginPeerLimit(context('GET', '/api/products'))).toBe(true);
    delete process.env.RENDER;
    expect(skipLoginPeerLimit(context('POST', '/api/auth/login'))).toBe(true);
  });
});
