import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';

/** Steadfast Courier (packzy) merchant API. Keys come from the environment. */
export const STEADFAST_BASE_URL =
  process.env.STEADFAST_BASE_URL || 'https://portal.packzy.com/api/v1';

export const steadfastTrackingUrl = (code: string) =>
  `https://steadfast.com.bd/t/${encodeURIComponent(code)}`;

export interface SteadfastConsignment {
  consignment_id: number | string;
  invoice: string;
  tracking_code: string;
  status?: string;
}

export interface SteadfastOrderRequest {
  invoice: string;
  recipient_name: string;
  recipient_phone: string;
  recipient_address: string;
  cod_amount: number;
  note?: string;
  item_description?: string;
}

export function steadfastConfigured(): boolean {
  return Boolean(
    process.env.STEADFAST_API_KEY && process.env.STEADFAST_SECRET_KEY,
  );
}

type Fetch = typeof fetch;

type SteadfastReply = Record<string, unknown> & {
  status?: number;
  message?: string;
  errors?: unknown;
};

export class SteadfastClient {
  constructor(private readonly fetcher: Fetch = fetch) {}

  private async call<T>(path: string, body?: unknown): Promise<T> {
    if (!steadfastConfigured())
      throw new ServiceUnavailableException(
        'Steadfast is not connected yet. Add STEADFAST_API_KEY and STEADFAST_SECRET_KEY to the backend settings.',
      );
    let res: Response;
    try {
      res = await this.fetcher(STEADFAST_BASE_URL + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Api-Key': process.env.STEADFAST_API_KEY!,
          'Secret-Key': process.env.STEADFAST_SECRET_KEY!,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new BadGatewayException(
        'Steadfast could not be reached. Try again in a minute.',
      );
    }
    const raw = await res.text().catch(() => '');
    let json:
      | (Record<string, unknown> & {
          status?: number;
          message?: string;
          errors?: unknown;
        })
      | null = null;
    try {
      json = raw ? (JSON.parse(raw) as SteadfastReply) : null;
    } catch {
      json = null;
    }
    if (
      !res.ok ||
      !json ||
      (typeof json.status === 'number' && json.status >= 400)
    ) {
      // Steadfast says "missing API credentials" for bad keys, but a bare
      // "Unauthorized Access" for a tracking code it does not recognise.
      if (/missing api credentials/i.test(json?.message ?? raw))
        throw new BadGatewayException(
          'Steadfast rejected the API keys. Check STEADFAST_API_KEY and STEADFAST_SECRET_KEY.',
        );
      const detail =
        json?.errors && typeof json.errors === 'object'
          ? Object.values(json.errors as Record<string, unknown>)
              .flat()
              .join(' ')
          : json?.message || raw.slice(0, 200);
      throw new BadGatewayException(
        `Steadfast: ${detail || 'request failed (' + res.status + ')'}`,
      );
    }
    return json as unknown as T;
  }

  async createOrder(
    order: SteadfastOrderRequest,
  ): Promise<SteadfastConsignment> {
    const res = await this.call<{ consignment?: SteadfastConsignment }>(
      '/create_order',
      order,
    );
    if (!res.consignment?.tracking_code)
      throw new BadGatewayException(
        'Steadfast did not return a tracking code.',
      );
    return res.consignment;
  }

  async statusByTrackingCode(code: string): Promise<string> {
    try {
      const res = await this.call<{ delivery_status?: string }>(
        `/status_by_trackingcode/${encodeURIComponent(code)}`,
      );
      return res.delivery_status ?? '';
    } catch (e) {
      if (/Unauthorized Access$/.test((e as Error).message))
        throw new BadGatewayException(
          `Steadfast doesn't recognise tracking code ${code}.`,
        );
      throw e;
    }
  }

  async balance(): Promise<number | null> {
    const res = await this.call<{ current_balance?: number }>('/get_balance');
    return typeof res.current_balance === 'number' ? res.current_balance : null;
  }
}
