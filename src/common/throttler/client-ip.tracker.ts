import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { readAuthCookies } from '../auth/auth-cookies.js';

function headerValue(req: Request, name: string): string | undefined {
  const raw = req.headers[name];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim();
  return first || undefined;
}

/**
 * Rate-limit key: the real client IP.
 *
 * Express has no `trust proxy` set here, so `req.ip` is the address of
 * whatever connected last. Behind a host's proxy that's platform
 * infrastructure, which would put every visitor in one shared bucket (10
 * logins/min for the whole site).
 *
 * - Vercel overwrites `x-real-ip` / `x-forwarded-for` with the client's IP.
 * - Render appends to `x-forwarded-for`. Shoppers arrive through the
 *   storefront's `/api` rewrite, so the first entry is the shopper. A caller
 *   that skips the storefront can forge it; `loginPeerTracker` covers logins.
 * - Anywhere else the headers are client-controlled, so only `req.ip` is used.
 */
export function clientIpTracker(req: Record<string, any>): Promise<string> {
  const request = req as Request;
  if (process.env.VERCEL) {
    const realIp = headerValue(request, 'x-real-ip');
    if (realIp) return Promise.resolve(realIp);
  }
  if (process.env.VERCEL || process.env.RENDER) {
    const forwarded = headerValue(request, 'x-forwarded-for');
    if (forwarded) return Promise.resolve(forwarded);
  }
  return Promise.resolve(request.ip ?? 'unknown');
}

/** Throttler for requests that only read. Its counters stay in memory. */
export const READ_THROTTLER = 'read';

/** What every shopper's browser reads just by looking around the shop. */
const SHOP_READ =
  /^\/(?:api\/)?(?:(?:products|categories|offers|reviews|site-settings)(?:\/|$)|auth\/profile\/?$)/;

export function isRead(context: ExecutionContext): boolean {
  const { method } = context.switchToHttp().getRequest<Request>();
  return method === 'GET' || method === 'HEAD';
}

/**
 * Reads per minute, per address and route. Mobile carriers put many shoppers
 * behind one address and a home page visit lists products twice, so 60 was
 * only about 30 visits a minute for all of them.
 */
export function readLimit(context: ExecutionContext): number {
  const { path } = context.switchToHttp().getRequest<Request>();
  return SHOP_READ.test(path) ? 300 : 60;
}

/**
 * Session refresh: visitors who are not signed in also call it, once per page
 * load, and are refused. They get their own bucket so they can't use up the
 * limit of signed-in customers behind the same address.
 */
export async function refreshTracker(
  req: Record<string, any>,
): Promise<string> {
  const request = req as Request;
  const body = request.body as { refresh_token?: unknown } | undefined;
  const signedIn =
    body?.refresh_token ?? readAuthCookies(request)?.refresh_token;
  const ip = await clientIpTracker(request);
  return signedIn ? ip : `${ip}|guest`;
}

/**
 * Second login limit on Render, keyed on the address that really connected
 * (`cf-connecting-ip`, set by Render's edge and not forgeable) plus the
 * account. It stops password guessing with forged `x-forwarded-for` values,
 * without putting all storefront shoppers (who share Vercel's addresses) in
 * one bucket.
 */
export function loginPeerTracker(req: Record<string, any>): Promise<string> {
  const request = req as Request;
  const peer =
    headerValue(request, 'cf-connecting-ip') ?? request.ip ?? 'unknown';
  const email: unknown = (request.body as { email?: unknown } | undefined)
    ?.email;
  const account =
    typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
  return Promise.resolve(`${peer}|${account}`);
}

/** The login limit above applies only to password logins, only on Render. */
export function skipLoginPeerLimit(context: ExecutionContext): boolean {
  if (!process.env.RENDER) return true;
  const { method, path } = context.switchToHttp().getRequest<Request>();
  return !(method === 'POST' && /\/auth\/(login|admin-login)\/?$/i.test(path));
}
