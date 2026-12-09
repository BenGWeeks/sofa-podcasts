/**
 * Search and trending: the Podcast Index API when a key is set (its secret stays on this
 * server and never reaches the page), otherwise Apple's public, keyless iTunes Search API.
 */
import { createHash } from 'node:crypto';
import type { PodcastSummary } from '../shared/api.ts';
import { USER_AGENT } from './safe-fetch.ts';

export interface DiscoveryConfig {
  key?: string;
  secret?: string;
  country: string;
}

type GetJson = (url: string, headers?: Record<string, string>) => Promise<unknown>;

const PI = 'https://api.podcastindex.org/api/1.0';

/** Podcast Index's auth headers: SHA-1 of key + secret + the time, in seconds. */
export function podcastIndexHeaders(key: string, secret: string, nowSeconds: number): Record<string, string> {
  const date = String(nowSeconds);
  return {
    'User-Agent': USER_AGENT,
    'X-Auth-Key': key,
    'X-Auth-Date': date,
    Authorization: createHash('sha1').update(key + secret + date).digest('hex'),
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function httpsOrEmpty(value: string): string {
  try { const u = new URL(value); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch { return ''; }
}

export function fromPodcastIndex(json: unknown): PodcastSummary[] {
  const feeds = (json as { feeds?: unknown[] })?.feeds;
  if (!Array.isArray(feeds)) return [];
  return feeds.flatMap((f) => {
    const r = f as Record<string, unknown>;
    const feedUrl = httpsOrEmpty(str(r.url));
    if (!feedUrl || r.dead === 1) return [];
    const out: PodcastSummary = {
      feedUrl,
      title: str(r.title) || 'Untitled podcast',
      author: str(r.author) || str(r.ownerName),
      image: httpsOrEmpty(str(r.artwork) || str(r.image)),
      description: str(r.description).slice(0, 600),
      source: 'podcastindex',
    };
    const guid = str(r.podcastGuid);
    if (guid) out.podcastGuid = guid;
    return [out];
  });
}

export function fromItunes(json: unknown): PodcastSummary[] {
  const results = (json as { results?: unknown[] })?.results;
  if (!Array.isArray(results)) return [];
  return results.flatMap((x) => {
    const r = x as Record<string, unknown>;
    const feedUrl = httpsOrEmpty(str(r.feedUrl));
    if (!feedUrl) return [];
    return [{
      feedUrl,
      title: str(r.collectionName) || str(r.trackName) || 'Untitled podcast',
      author: str(r.artistName),
      image: httpsOrEmpty(str(r.artworkUrl600) || str(r.artworkUrl100)),
      source: 'itunes' as const,
    }];
  });
}

export class Discovery {
  #config: DiscoveryConfig;
  #getJson: GetJson;
  #now: () => number;

  constructor(config: DiscoveryConfig, getJson: GetJson, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#config = config;
    this.#getJson = getJson;
    this.#now = now;
  }

  get mode(): 'podcastindex' | 'itunes' {
    return this.#config.key && this.#config.secret ? 'podcastindex' : 'itunes';
  }

  #pi(path: string): Promise<unknown> {
    return this.#getJson(`${PI}${path}`, podcastIndexHeaders(this.#config.key!, this.#config.secret!, this.#now()));
  }

  async search(query: string): Promise<PodcastSummary[]> {
    const q = query.trim().slice(0, 200);
    if (!q) return [];
    if (this.mode === 'podcastindex') return fromPodcastIndex(await this.#pi(`/search/byterm?q=${encodeURIComponent(q)}&max=40`));
    return fromItunes(await this.#getJson(`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=40&term=${encodeURIComponent(q)}`));
  }

  async trending(): Promise<PodcastSummary[]> {
    if (this.mode === 'podcastindex') return fromPodcastIndex(await this.#pi('/podcasts/trending?max=40&lang=en'));
    // Apple's chart gives ids only; one lookup turns them into feeds.
    const chart = await this.#getJson(`https://rss.marketingtools.apple.com/api/v2/${this.#config.country}/podcasts/top/30/podcasts.json`) as { feed?: { results?: { id?: unknown }[] } };
    const ids = (chart?.feed?.results ?? []).map((r) => str(r.id)).filter((id) => /^\d{1,12}$/.test(id));
    if (!ids.length) return [];
    return fromItunes(await this.#getJson(`https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=podcast`));
  }
}
