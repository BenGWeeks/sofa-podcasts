/**
 * Search and trending: the Podcast Index API when a key is set (its secret stays on this
 * server and never reaches the page), otherwise Apple's public, keyless iTunes Search API.
 *
 * Charts are served from the last good copy at once and refreshed behind it. Sources are tried
 * in order, each with a short time limit: Podcast Index (with a key), Apple's iTunes RSS charts,
 * then Apple's newer marketing feed, which often hangs.
 */
import { createHash } from 'node:crypto';
import { CHARTS, type ChartId, type PodcastSummary } from '../shared/api.ts';
import { MemoryChartStore, type ChartStore } from './charts.ts';
import { USER_AGENT } from './safe-fetch.ts';

export interface DiscoveryConfig {
  key?: string;
  secret?: string;
  country: string;
}

type GetJson = (url: string, headers?: Record<string, string>, timeoutMs?: number) => Promise<unknown>;

/** Each chart source gets this long; the next one is tried after it. */
export const CHART_TIMEOUT_MS = 5_000;
/** A saved chart older than this is still served, and refreshed behind it. */
export const CHART_FRESH_MS = 60 * 60_000;
const CHART_SIZE = 40;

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

/** One result per feed: directories sometimes list a show twice. */
function unique(results: PodcastSummary[]): PodcastSummary[] {
  const seen = new Set<string>();
  return results.filter((r) => { const key = r.feedUrl || r.itunesId!; return !seen.has(key) && !!seen.add(key); });
}

export function fromPodcastIndex(json: unknown): PodcastSummary[] {
  const feeds = (json as { feeds?: unknown[] })?.feeds;
  if (!Array.isArray(feeds)) return [];
  return unique(feeds.flatMap((f) => {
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
  }));
}

export function fromItunes(json: unknown): PodcastSummary[] {
  const results = (json as { results?: unknown[] })?.results;
  if (!Array.isArray(results)) return [];
  return unique(results.flatMap((x) => {
    const r = x as Record<string, unknown>;
    const feedUrl = httpsOrEmpty(str(r.feedUrl));
    if (!feedUrl) return [];
    const id = itunesId(r.collectionId);
    return [{
      feedUrl,
      ...(id ? { itunesId: id } : {}),
      title: str(r.collectionName) || str(r.trackName) || 'Untitled podcast',
      author: str(r.artistName),
      image: httpsOrEmpty(str(r.artworkUrl600) || str(r.artworkUrl100)),
      source: 'itunes' as const,
    }];
  }));
}

const itunesId = (v: unknown): string => {
  const id = typeof v === 'number' ? String(v) : str(v);
  return /^\d{1,12}$/.test(id) ? id : '';
};

/** Apple's artwork addresses end in the size wanted: ask for one that looks sharp on a TV. */
const largeArt = (url: string): string => httpsOrEmpty(url.replace(/\/\d+x\d+bb\.(png|jpg|jpeg|webp)$/i, '/600x600bb.jpg'));

const label = (v: unknown): string => str((v as { label?: unknown } | undefined)?.label);

/** itunes.apple.com/<country>/rss/toppodcasts/…/json: everything but the feed address. */
export function fromItunesRss(json: unknown): PodcastSummary[] {
  const entry = (json as { feed?: { entry?: unknown } } | null)?.feed?.entry;
  // Apple writes a chart of one as an object, not a list.
  const entries = Array.isArray(entry) ? entry : entry ? [entry] : [];
  return unique(entries.flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const id = itunesId((r.id as { attributes?: Record<string, unknown> } | undefined)?.attributes?.['im:id']);
    const title = label(r['im:name']);
    if (!id || !title) return [];
    const images = Array.isArray(r['im:image']) ? r['im:image'] : [];
    const summary: PodcastSummary = { feedUrl: '', itunesId: id, title, author: label(r['im:artist']), image: largeArt(label(images.at(-1))), source: 'itunes' };
    const description = label(r.summary).slice(0, 600);
    if (description) summary.description = description;
    return [summary];
  }));
}

/** rss.marketingtools.apple.com: the same chart in another shape, also without feed addresses. */
export function fromMarketingFeed(json: unknown): PodcastSummary[] {
  const results = (json as { feed?: { results?: unknown } } | null)?.feed?.results;
  if (!Array.isArray(results)) return [];
  return unique(results.flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const id = itunesId(r.id);
    const title = str(r.name);
    return id && title ? [{ feedUrl: '', itunesId: id, title, author: str(r.artistName), image: largeArt(str(r.artworkUrl100)), source: 'itunes' as const }] : [];
  }));
}

export class Discovery {
  #config: DiscoveryConfig;
  #getJson: GetJson;
  #now: () => number;
  #charts: ChartStore;
  /** Chart refreshes under way, so several requests share one. */
  #refreshing = new Map<string, Promise<PodcastSummary[]>>();

  constructor(config: DiscoveryConfig, getJson: GetJson, now: () => number = () => Math.floor(Date.now() / 1000), charts: ChartStore = new MemoryChartStore()) {
    this.#charts = charts;
    this.#config = config;
    this.#getJson = getJson;
    this.#now = now;
  }

  get mode(): 'podcastindex' | 'itunes' {
    return this.#config.key && this.#config.secret ? 'podcastindex' : 'itunes';
  }

  #pi(path: string, timeoutMs?: number): Promise<unknown> {
    return this.#getJson(`${PI}${path}`, podcastIndexHeaders(this.#config.key!, this.#config.secret!, this.#now()), timeoutMs);
  }

  async search(query: string): Promise<PodcastSummary[]> {
    const q = query.trim().slice(0, 200);
    if (!q) return [];
    if (this.mode === 'podcastindex') return fromPodcastIndex(await this.#pi(`/search/byterm?q=${encodeURIComponent(q)}&max=40`));
    return fromItunes(await this.#getJson(`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=40&term=${encodeURIComponent(q)}`));
  }

  // --- charts ---

  #key(id: ChartId): string { return `${this.mode}:${this.#config.country}:${id}`; }

  /** A chart: the saved one at once (refreshed behind it when old), else fetched now. */
  async chart(id: ChartId = 'top'): Promise<PodcastSummary[]> {
    const saved = this.#charts.get(this.#key(id));
    if (!saved) return this.refreshChart(id);
    const incomplete = saved.results.some((r) => !r.feedUrl);
    if (incomplete || Math.abs(this.#now() * 1000 - saved.at) > CHART_FRESH_MS) this.refreshChart(id).catch(() => undefined);
    return saved.results;
  }

  /** Fetch a chart from the first source that answers with one, and save it. */
  refreshChart(id: ChartId): Promise<PodcastSummary[]> {
    const key = this.#key(id);
    let job = this.#refreshing.get(key);
    if (!job) {
      job = this.#fetchChart(id).finally(() => this.#refreshing.delete(key));
      this.#refreshing.set(key, job);
    }
    return job;
  }

  async #fetchChart(id: ChartId): Promise<PodcastSummary[]> {
    const { genre, category } = CHARTS.find((c) => c.id === id)!;
    const { country } = this.#config;
    const sources: (() => Promise<PodcastSummary[]>)[] = [];
    if (this.mode === 'podcastindex') {
      sources.push(async () => fromPodcastIndex(await this.#pi(`/podcasts/trending?max=${CHART_SIZE}&lang=en${category ? `&cat=${encodeURIComponent(category)}` : ''}`, CHART_TIMEOUT_MS)));
    }
    sources.push(async () => fromItunesRss(await this.#getJson(`https://itunes.apple.com/${country}/rss/toppodcasts/limit=${CHART_SIZE}${genre ? `/genre=${genre}` : ''}/json`, undefined, CHART_TIMEOUT_MS)));
    // The marketing feed has no genre charts.
    if (!genre) sources.push(async () => fromMarketingFeed(await this.#getJson(`https://rss.marketingtools.apple.com/api/v2/${country}/podcasts/top/30/podcasts.json`, undefined, CHART_TIMEOUT_MS)));

    let failure: unknown = new Error('The charts are empty');
    for (const source of sources) {
      try {
        const results = this.#withKnownFeeds(await source());
        if (!results.length) continue;
        this.#save(id, results);
        // Feed addresses that are still missing are looked up behind it: opening a show works without.
        if (results.some((r) => !r.feedUrl)) void this.#fillFeeds(id, results);
        return results;
      } catch (e) { failure = e; }
    }
    throw failure;
  }

  #save(id: ChartId, results: PodcastSummary[]): void {
    this.#charts.set(this.#key(id), { at: this.#now() * 1000, results });
  }

  /** Feed addresses from the saved charts, so most refreshes need no lookup at all. */
  #withKnownFeeds(results: PodcastSummary[]): PodcastSummary[] {
    if (results.every((r) => r.feedUrl)) return results;
    const known = new Map<string, string>();
    for (const { id } of CHARTS) for (const r of this.#charts.get(this.#key(id))?.results ?? []) if (r.itunesId && r.feedUrl) known.set(r.itunesId, r.feedUrl);
    return results.map((r) => (r.feedUrl ? r : { ...r, feedUrl: known.get(r.itunesId ?? '') ?? '' }));
  }

  async #lookup(ids: string[]): Promise<Map<string, string>> {
    const found = fromItunes(await this.#getJson(`https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=podcast`, undefined, CHART_TIMEOUT_MS));
    return new Map(found.flatMap((r) => (r.itunesId ? [[r.itunesId, r.feedUrl] as const] : [])));
  }

  async #fillFeeds(id: ChartId, results: PodcastSummary[]): Promise<void> {
    try {
      const missing = results.flatMap((r) => (!r.feedUrl && r.itunesId ? [r.itunesId] : []));
      const feeds = await this.#lookup(missing);
      if (!feeds.size && missing.length > 5) return; // an empty answer, not a page of feedless shows
      // Shows Apple lists without a public feed (subscriber-only ones) can't be played here: leave them out.
      this.#save(id, results.map((r) => (r.feedUrl ? r : { ...r, feedUrl: feeds.get(r.itunesId!) ?? '' })).filter((r) => r.feedUrl));
    } catch { /* tried again with the next request */ }
  }

  /** The feed address of a chart entry that came without one. '' if Apple knows none. */
  async feedFor(id: string): Promise<string> {
    if (!itunesId(id)) return '';
    const [known] = this.#withKnownFeeds([{ feedUrl: '', itunesId: id, title: '', author: '', image: '', source: 'itunes' }]);
    return known?.feedUrl || ((await this.#lookup([id])).get(id) ?? '');
  }

  /**
   * At server start (the TV logs in, the network may not be up yet): get every chart, so Home has
   * them before anyone looks. Tries again for a few minutes while any is missing.
   */
  async warm(tries = 8, waitMs = 20_000): Promise<void> {
    for (let i = 0; i < tries; i++) {
      const done = await Promise.allSettled(CHARTS.map((c) => this.chart(c.id)));
      if (done.every((d) => d.status === 'fulfilled')) return;
      await new Promise<void>((resolve) => { setTimeout(resolve, waitMs).unref(); });
    }
  }
}
