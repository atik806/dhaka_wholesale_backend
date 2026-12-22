import { Logger } from '@nestjs/common';

/** Render's free plan sleeps a service after 15 minutes without traffic. */
export const KEEP_ALIVE_INTERVAL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Requests this service's own public URL every 10 minutes so Render counts
 * traffic and never puts it to sleep. Render sets RENDER_EXTERNAL_URL itself;
 * everywhere else this does nothing. A sleeping process can't wake itself, so
 * `.github/workflows/keep-alive.yml` pings from outside as a backup.
 */
export function startKeepAlive(
  baseUrl = process.env.RENDER_EXTERNAL_URL,
): NodeJS.Timeout | undefined {
  if (!baseUrl) return undefined;
  const logger = new Logger('KeepAlive');
  const url = `${baseUrl.replace(/\/+$/, '')}/api/health`;

  const ping = async () => {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.arrayBuffer();
      if (!res.ok) logger.warn(`Ping returned ${res.status}`);
    } catch (err) {
      logger.warn(`Ping failed: ${(err as Error).message}`);
    }
  };

  const timer = setInterval(() => void ping(), KEEP_ALIVE_INTERVAL_MS);
  // Never hold the process open during shutdown.
  timer.unref();
  logger.log(`Pinging ${url} every 10 minutes`);
  return timer;
}
