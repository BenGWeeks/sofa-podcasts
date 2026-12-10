/** Calls to the app's small local server (server/api.ts). */
import { CLIENT_HEADER, type ChartId, type DictationReply, type DiscoverySource, type GuidEpisode, type PodcastSummary, type ServerConfig, type SourceSwitches } from '../../shared/api.ts';
import type { BoostRequest, PairingReply, PaymentMeta, RecentBoost, PaymentResult, PreparedPayment, QrBoostRequest, QrInvoice, ZapTarget, WalletSettingsUpdate, WalletStatus } from '../../shared/payments.ts';

export class ApiError extends Error {
  /** The HTTP status; 0 when the server could not be reached. */
  readonly status: number;
  constructor(message: string, status = 0) { super(message); this.status = status; }
}

/** The server's x-final-url header (encodeURI'd there), or '' if it is missing or bad. */
function finalUrlOf(res: Response): string {
  try { return decodeURI(res.headers.get('x-final-url') ?? ''); } catch { return ''; }
}

/** A switch the server couldn't save: with the switches it still keeps, when it said. */
export class SourceNotSaved extends ApiError {
  switches?: SourceSwitches;
  constructor(message: string, switches?: SourceSwitches) { super(message); this.switches = switches; }
}

async function get(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined), [CLIENT_HEADER]: '1' };
  if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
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
  /** One switch changed: the server merges it into what it keeps, and answers with all of them. */
  saveSource: async (change: Partial<SourceSwitches>): Promise<SourceSwitches> => {
    let res: Response;
    try { res = await fetch('/api/sources', { method: 'PATCH', body: JSON.stringify(change), headers: { 'content-type': 'application/json', [CLIENT_HEADER]: '1' } }); } catch { throw new SourceNotSaved('The app’s server is not running'); }
    const body = (await res.json().catch(() => null)) as (Partial<SourceSwitches> & { error?: string }) | null;
    const kept = typeof body?.apple === 'boolean' && typeof body?.lightning === 'boolean' ? { apple: body.apple, lightning: body.lightning } : undefined;
    if (res.ok && kept) return kept;
    throw new SourceNotSaved(body?.error ?? `Request failed (${res.status})`, kept);
  },
  search: async (q: string, source: DiscoverySource): Promise<PodcastSummary[]> => ((await (await get(`/api/search?q=${encodeURIComponent(q)}&source=${source}`)).json()) as { results: PodcastSummary[] }).results,
  /** Home's Lightning shows (the server has a Podcast Index key). */
  /** A show and episode by their guids (Podcast Index); null if it has none. */
  episodeByGuid: async (guid: string, item: string, signal?: AbortSignal): Promise<GuidEpisode | null> => {
    const res = await fetch(`/api/episode-by-guid?guid=${encodeURIComponent(guid)}&item=${encodeURIComponent(item)}`, { headers: { [CLIENT_HEADER]: '1' }, signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Podcast Index didn’t answer');
    return (await res.json()) as GuidEpisode;
  },
  lightning: async (): Promise<PodcastSummary[]> => ((await (await get('/api/lightning')).json()) as { results: PodcastSummary[] }).results,
  chart: async (id: ChartId): Promise<PodcastSummary[]> => ((await (await get(`/api/trending?chart=${id}`)).json()) as { results: PodcastSummary[] }).results,
  /** The feed of a chart entry that came without one. */
  feedUrl: async (itunesId: string): Promise<string> => ((await (await get(`/api/feed-url?id=${itunesId}`)).json()) as { feedUrl: string }).feedUrl,
  /** Sofa listens and returns the words. Aborting tells it to stop. */
  dictate: async (signal: AbortSignal): Promise<DictationReply> => (await get('/api/dictate', { method: 'POST', signal })).json(),
  /** Anything public on the internet, through the server (podcast hosts rarely allow CORS). */
  fetchText: async (url: string): Promise<string> => (await get(`/api/fetch?url=${encodeURIComponent(url)}`)).text(),
  fetchJson: async (url: string): Promise<unknown> => JSON.parse(await (await get(`/api/fetch?url=${encodeURIComponent(url)}`)).text()),
  opmlFiles: async (): Promise<{ folder: string; files: string[] }> => (await get('/api/opml/local')).json(),
  opmlFile: async (name: string): Promise<string> => (await get(`/api/opml/local?name=${encodeURIComponent(name)}`)).text(),
};

const call = async <T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> =>
  (await get(path, body === undefined ? { method } : { method, body: JSON.stringify(body) })).json() as Promise<T>;

/**
 * The wallet kept by the server (server/payments/routes.ts), only when WALLET is unlocked in the
 * build. The page only asks; it never holds the wallet's connection string. Kept apart from qrApi
 * so that a build with WALLET off holds none of these paths: every use is behind WALLET.
 */
export const walletApi = {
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
};

/** Boosts by QR code (QR_BOOSTS): the server asks the address for an invoice and checks it; the phone pays. */
export const qrApi = {
  qrInvoice: (req: QrBoostRequest) => call<QrInvoice>('POST', '/api/qr/invoice', req),
  /** The feed read again for a boost (https on every hop, never cached), and the address it was finally read from. */
  paymentFeed: async (feedUrl: string): Promise<{ xml: string; finalUrl: string }> => {
    const res = await get(`/api/payment-details?feed=${encodeURIComponent(feedUrl)}`);
    return { xml: await res.text(), finalUrl: finalUrlOf(res) };
  },
  qrPaid: (id: string) => call<{ paid: boolean | null }>('GET', `/api/qr/paid?id=${encodeURIComponent(id)}`),
};

/** ZAPS only: every use is behind it, so a build with it off holds none of this. */
export const zapApi = {
  /** Who a boost to this value block would zap, or null (a plain boost). */
  zapTarget: (value: unknown) => call<{ target: ZapTarget | null }>('POST', '/api/qr/zap-target', { value }),
};
