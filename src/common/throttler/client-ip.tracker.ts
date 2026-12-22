import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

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
