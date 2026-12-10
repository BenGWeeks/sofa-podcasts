/** Calls to the app's small local server (server/api.ts). */
import { CLIENT_HEADER, type ChartId, type DictationReply, type PodcastSummary, type ServerConfig } from '../../shared/api.ts';
import type { BoostRequest, PairingReply, PaymentMeta, RecentBoost, PaymentResult, PreparedPayment, QrBoostRequest, QrInvoice, WalletSettingsUpdate, WalletStatus } from '../../shared/payments.ts';

export class ApiError extends Error {
  /** The HTTP status; 0 when the server could not be reached. */
  readonly status: number;
  constructor(message: string, status = 0) { super(message); this.status = status; }
}

/** The server's x-final-url header (encodeURI'd there), or '' if it is missing or bad. */
function finalUrlOf(res: Response): string {
  try { return decodeURI(res.headers.get('x-final-url') ?? ''); } catch { return ''; }
}

async function get(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  const headers: Record<string, string> = { [CLIENT_HEADER]: '1' };
  if (init.body) headers['content-type'] = 'application/json';
  try { res = await fetch(path, { ...init, headers }); } catch { throw new ApiError('The app’s server is not running'); }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try { message = ((await res.json()) as { error?: string }).error ?? message; } catch { /* not JSON */ }
    throw new ApiError(message, res.status);
  }
  return res;
}

export const api = {
  config: async (): Promise<ServerConfig> => (await get('/api/config')).json(),
  search: async (q: string): Promise<PodcastSummary[]> => ((await (await get(`/api/search?q=${encodeURIComponent(q)}`)).json()) as { results: PodcastSummary[] }).results,
  chart: async (id: ChartId): Promise<PodcastSummary[]> => ((await (await get(`/api/trending?chart=${id}`)).json()) as { results: PodcastSummary[] }).results,
  /** The feed of a chart entry that came without one. */
  feedUrl: async (itunesId: string): Promise<string> => ((await (await get(`/api/feed-url?id=${itunesId}`)).json()) as { feedUrl: string }).feedUrl,
  /** Sofa listens and returns the words. Aborting tells it to stop. */
  dictate: async (signal: AbortSignal): Promise<DictationReply> => (await get('/api/dictate', { method: 'POST', signal })).json(),
  /** Anything public on the internet, through the server (podcast hosts rarely allow CORS). */
  fetchText: async (url: string): Promise<string> => (await get(`/api/fetch?url=${encodeURIComponent(url)}`)).text(),
  /** A feed, and the address it was finally read from (after redirects). */
  fetchFeed: async (url: string): Promise<{ text: string; finalUrl: string }> => {
    const res = await get(`/api/fetch?url=${encodeURIComponent(url)}`);
    return { text: await res.text(), finalUrl: finalUrlOf(res) };
  },
  fetchJson: async (url: string): Promise<unknown> => JSON.parse(await (await get(`/api/fetch?url=${encodeURIComponent(url)}`)).text()),
  opmlFiles: async (): Promise<{ folder: string; files: string[] }> => (await get('/api/opml/local')).json(),
  opmlFile: async (name: string): Promise<string> => (await get(`/api/opml/local?name=${encodeURIComponent(name)}`)).text(),
};

const call = async <T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> =>
  (await get(path, body === undefined ? { method } : { method, body: JSON.stringify(body) })).json() as Promise<T>;

/**
 * Payments, made by the server (server/payments/routes.ts), only when they are unlocked in the
 * build. The page only asks; it never holds the wallet's connection string or pays an invoice.
 */
export const payApi = {
  wallet: () => call<WalletStatus>('GET', '/api/wallet'),
  removeWallet: () => call<WalletStatus>('DELETE', '/api/wallet'),
  openPairing: () => call<PairingReply>('POST', '/api/wallet/pairing'),
  /** Close the phone's page, if `session` (the one this screen shows) is still the open one. */
  closePairing: (session: string) => call<WalletStatus>('DELETE', `/api/wallet/pairing?session=${encodeURIComponent(session)}`),
  /** The add-wallet screen showing `session` is still there (the page closes a few seconds after it stops asking). `pairing` false: it has gone. */
  renewPairing: (session: string) => call<WalletStatus>('POST', '/api/wallet/pairing/renew', { session }),
  /** The owner checked their wallet about a payment that may or may not have gone. */
  resolvePayment: (id: string, wentThrough: boolean) => call<WalletStatus>('POST', '/api/boost/resolve', { id, wentThrough }),
  /** Boosts of this episode under way or in the last 24 hours. */
  recentBoosts: (meta: PaymentMeta) => call<{ attempts: RecentBoost[] }>('POST', '/api/boost/recent', { meta }),
  settings: (update: WalletSettingsUpdate) => call<WalletStatus>('POST', '/api/wallet/settings', update),
  prepareBoost: (req: BoostRequest) => call<PreparedPayment>('POST', '/api/boost/prepare', req),
  confirmBoost: (confirmId: string) => call<PaymentResult>('POST', '/api/boost/confirm', { confirmId }),
  cancelBoost: (confirmId: string) => call<{ ok: true }>('POST', '/api/boost/cancel', { confirmId }),
  qrInvoice: (req: QrBoostRequest) => call<QrInvoice>('POST', '/api/qr/invoice', req),
  /** A feed's XML for reading who to pay (https on every hop, never cached). */
  /** The feed read again for a boost, and the https address it was finally read from. */
  paymentFeed: async (feedUrl: string): Promise<{ xml: string; finalUrl: string }> => {
    const res = await get(`/api/payment-details?feed=${encodeURIComponent(feedUrl)}`);
    return { xml: await res.text(), finalUrl: finalUrlOf(res) };
  },
  qrPaid: (id: string) => call<{ paid: boolean | null }>('GET', `/api/qr/paid?id=${encodeURIComponent(id)}`),
};
