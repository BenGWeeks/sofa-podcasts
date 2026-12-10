/** Calls to the app's small local server (server/api.ts). */
import { CLIENT_HEADER, type ChartId, type DictationReply, type DiscoverySource, type PodcastSummary, type ServerConfig, type SourceSwitches } from '../../shared/api.ts';

export class ApiError extends Error {}

/** A switch the server couldn't save: with the switches it still keeps, when it said. */
export class SourceNotSaved extends ApiError {
  switches?: SourceSwitches;
  constructor(message: string, switches?: SourceSwitches) { super(message); this.switches = switches; }
}

async function get(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try { res = await fetch(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [CLIENT_HEADER]: '1' } }); } catch { throw new ApiError('The app’s server is not running'); }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try { message = ((await res.json()) as { error?: string }).error ?? message; } catch { /* not JSON */ }
    throw new ApiError(message);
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
  /** NWC_URL from .env, if set. Held in memory by payments/wallet-source.ts; never logged. */
  envWallet: async (): Promise<string | null> => ((await (await get('/api/wallet/env')).json()) as { url: string | null }).url,
};
