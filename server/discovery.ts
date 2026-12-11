/**
 * Search, Apple's charts and the Lightning shows.
 *
 * Search: the Podcast Index API when a key is set and the page asks for it (the key and secret
 * stay on this server and never reach the page), otherwise Apple's public, keyless iTunes Search.
 *
 * Apple's charts: Apple's iTunes RSS charts, then its newer marketing feed, which often hangs.
 * The Lightning shows (with a key only): Podcast Index's feeds with a `podcast:value` block.
 * Both are served from the last good copy at once and refreshed behind it, each source with a
 * short time limit.
 */
import { createHash } from 'node:crypto';
import { CHARTS, UNTITLED_EPISODE, type ChartId, type DiscoverySource, type GuidEpisode, type PodcastSummary } from '../shared/api.ts';
import { MemoryChartStore, type ChartStore } from './charts.ts';
import { USER_AGENT } from './safe-fetch.ts';
import { OPEN_GATE, SourceOff, type SourceGate } from './sources.ts';

export interface DiscoveryConfig {
  key?: string;
  secret?: string;
  country: string;
}

/** `maxBytes`: a longer answer is refused, unread. */
type GetJson = (url: string, headers?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal, maxBytes?: number) => Promise<unknown>;

/** Each chart source gets this long; the next one is tried after it. */
export const CHART_TIMEOUT_MS = 5_000;
/** A saved chart older than this is still served, and refreshed behind it. */
export const CHART_FRESH_MS = 60 * 60_000;
const CHART_SIZE = 40;
/** Podcast Index's most popular value feeds asked for; the live, recent, English ones are kept. */
export const LIGHTNING_POOL = 200;
/** A Lightning show must have published within this long. */
export const LIGHTNING_RECENT_S = 60 * 24 * 60 * 60;
/** Feed addresses found by lookups, kept in memory (the newest). */
const FOUND_KEPT = 5000;
/** A date further ahead than this (clocks a little apart) is wrong, not recent. */
const FUTURE_SLACK_S = 10 * 60;
const LIGHTNING_KEY = 'podcastindex:lightning';
/** Shows and episodes found by guid, kept in memory: how many, and how long (found, not found). */
const BY_GUID_KEPT = 500;
const BY_GUID_FOUND_S = 6 * 60 * 60;
const BY_GUID_MISSING_S = 60 * 60;
/** Podcast Index's answer about one show or episode, at most (its episode answer can carry long notes). */
export const BY_GUID_MAX_BYTES = 256 * 1024;
const MAX_KEPT_TEXT = 300;
const MAX_KEPT_URL = 2048;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** An episode guid asked about: any text, as feeds have them, but short and plain. */
export const validItemGuid = (item: string): boolean => item.length > 0 && item.length <= 2048 && !/\p{Cc}/u.test(item);

/** Asked for the Lightning shows without a Podcast Index key. */
export class NoPodcastIndexKey extends Error {
  constructor() { super('Lightning shows need a Podcast Index key'); }
}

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
    if (!f || typeof f !== 'object') return [];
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
    if (hasValueBlock(r.value)) out.value = true;
    return [out];
  }));
}

/** Podcast Index's `value` field: a block with at least one destination. */
const hasValueBlock = (v: unknown): boolean => {
  const destinations = (v as { destinations?: unknown } | null)?.destinations;
  return Array.isArray(destinations) && destinations.length > 0;
};

/**
 * `/podcasts/bytag?podcast-value`: value feeds, most popular first. Kept in that order: those
 * still alive, in English (or with no language given) and recent: the newest episode's date when
 * Podcast Index gives one (`newestItemPubdate` or `newestItemPublishTime`), otherwise the feed's
 * `lastUpdateTime` (when the feed last changed, which may not be a new episode), in the last 60
 * days. `bytag` documents only `lastUpdateTime`.
 */
export function lightningShows(json: unknown, nowSeconds: number, size = CHART_SIZE): PodcastSummary[] {
  const feeds = (json as { feeds?: unknown[] } | null)?.feeds;
  if (!Array.isArray(feeds)) return [];
  const live = feeds.filter((f) => {
    const r = (f ?? {}) as Record<string, unknown>;
    // A date more than ten minutes ahead is a mistake in the feed: it doesn't count (an episode's falls back to the update time).
    const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < nowSeconds + FUTURE_SLACK_S ? v : 0);
    const updated = time(r.newestItemPubdate) || time(r.newestItemPublishTime) || time(r.lastUpdateTime);
    const lang = str(r.language).toLowerCase();
    return hasValueBlock(r.value) && r.dead !== 1 && nowSeconds - updated < LIGHTNING_RECENT_S && (!lang || lang.startsWith('en'));
  });
  return fromPodcastIndex({ feeds: live }).slice(0, size);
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
  /** Charts whose missing feed addresses are being looked up (see refreshChart). */
  #filling = new Map<string, Promise<PodcastSummary[]>>();
  /** Apple feed lookups under way, by show id: opening a card shares the chart's lookup. */
  #looking = new Map<string, Promise<Map<string, string>>>();
  /**
   * Feed addresses lookups found while chart fills are under way, kept as soon as each lookup
   * answers: a card opened meanwhile finds its address before the fill that asked has settled.
   * Only a bridge: dropped when the last fill under way settles, so a show that comes back later
   * is looked up afresh.
   */
  #found = new Map<string, string>();
  /** Chart fills under way. */
  #fills = 0;
  #gate: SourceGate;
  /** Found by guid (episodeByGuid): the answer, or null for none, with when it was found. */
  #byGuid = new Map<string, { at: number; found: GuidEpisode | null }>();

  constructor(config: DiscoveryConfig, getJson: GetJson, now: () => number = () => Math.floor(Date.now() / 1000), charts: ChartStore = new MemoryChartStore(), gate: SourceGate = OPEN_GATE) {
    this.#gate = gate;
    this.#charts = charts;
    this.#config = config;
    this.#getJson = getJson;
    this.#now = now;
  }

  /** `podcastindex` when a Podcast Index key and secret are set. */
  get mode(): DiscoverySource {
    return this.#config.key && this.#config.secret ? 'podcastindex' : 'itunes';
  }

  /**
   * Every request to a directory goes through here: asked of the switches as it is sent (so a
   * follow-up never goes out after its source is switched off), and aborted if it is switched off
   * while under way.
   */
  #get(source: DiscoverySource, url: string, headers?: Record<string, string>, timeoutMs?: number, maxBytes?: number, stop?: AbortSignal): Promise<unknown> {
    if (!this.#gate.allowed(source)) return Promise.reject(new SourceOff(source));
    if (stop?.aborted) return Promise.reject(stop.reason);
    const off = this.#gate.signal(source);
    return this.#getJson(url, headers, timeoutMs, stop ? AbortSignal.any([off, stop]) : off, maxBytes);
  }

  #apple(url: string, timeoutMs?: number): Promise<unknown> { return this.#get('itunes', url, undefined, timeoutMs); }

  #pi(path: string, timeoutMs?: number, maxBytes?: number, stop?: AbortSignal): Promise<unknown> {
    return this.#get('podcastindex', `${PI}${path}`, podcastIndexHeaders(this.#config.key!, this.#config.secret!, this.#now()), timeoutMs, maxBytes, stop);
  }

  /**
   * Search exactly the source asked for (the page asks for the one its switches allow), never
   * another: Podcast Index only with a key. Its results don't say which feeds have a value
   * block, so the same search limited to those (`val=any`) marks them, as best it can: if that
   * fails, the results come unmarked.
   */
  async search(query: string, source: DiscoverySource): Promise<PodcastSummary[]> {
    if (source === 'podcastindex' && this.mode !== 'podcastindex') throw new NoPodcastIndexKey();
    const q = query.trim().slice(0, 200);
    if (!q) return [];
    if (source === 'podcastindex') {
      const term = `/search/byterm?q=${encodeURIComponent(q)}&max=40`;
      const marks = this.#pi(`${term}&val=any`).then(fromPodcastIndex).catch((): PodcastSummary[] => []);
      const [all, valued] = await Promise.all([this.#pi(term), marks]);
      const tippable = new Set(valued.map((r) => r.feedUrl));
      return fromPodcastIndex(all).map((r) => (tippable.has(r.feedUrl) ? { ...r, value: true as const } : r));
    }
    return fromItunes(await this.#apple(`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=40&term=${encodeURIComponent(q)}`));
  }

  // --- charts ---

  /** Apple's charts are saved per country (a key changes nothing about them). */
  #key(id: ChartId): string { return `itunes:${this.#config.country}:${id}`; }

  /** A chart: the saved one at once (refreshed behind it when old), else fetched now. */
  async chart(id: ChartId = 'top'): Promise<PodcastSummary[]> {
    const saved = this.#charts.get(this.#key(id));
    if (!saved) return this.refreshChart(id);
    const incomplete = saved.results.some((r) => !r.feedUrl);
    if (incomplete || Math.abs(this.#now() * 1000 - saved.at) > CHART_FRESH_MS) this.refreshChart(id).catch(() => undefined);
    return saved.results;
  }

  /**
   * Fetch a chart from the first source that answers with one, and save it. While its missing feed
   * addresses are still being looked up, that lookup is the refresh: no second one starts, so an
   * older lookup can never save over a newer chart.
   */
  refreshChart(id: ChartId): Promise<PodcastSummary[]> {
    const key = this.#key(id);
    const filling = this.#filling.get(key);
    if (filling) return filling;
    let job = this.#refreshing.get(key);
    if (!job) {
      job = this.#fetchChart(id).finally(() => this.#refreshing.delete(key));
      this.#refreshing.set(key, job);
    }
    return job;
  }

  async #fetchChart(id: ChartId): Promise<PodcastSummary[]> {
    const { genre } = CHARTS.find((c) => c.id === id)!;
    const { country } = this.#config;
    const sources: (() => Promise<PodcastSummary[]>)[] = [];
    sources.push(async () => fromItunesRss(await this.#apple(`https://itunes.apple.com/${country}/rss/toppodcasts/limit=${CHART_SIZE}${genre ? `/genre=${genre}` : ''}/json`, CHART_TIMEOUT_MS)));
    // The marketing feed has no genre charts.
    if (!genre) sources.push(async () => fromMarketingFeed(await this.#apple(`https://rss.marketingtools.apple.com/api/v2/${country}/podcasts/top/30/podcasts.json`, CHART_TIMEOUT_MS)));

    let failure: unknown = new Error('The charts are empty');
    for (const source of sources) {
      try {
        const results = this.#withKnownFeeds(await source());
        if (!results.length) continue;
        // Only cards with a feed address count: a chart with none never replaces one that has some.
        const key = this.#key(id);
        const last = this.#charts.get(key)?.results;
        const keep = !results.some((r) => r.feedUrl) && !!last?.some((r) => r.feedUrl);
        if (!keep) this.#save(id, results);
        // Feed addresses that are still missing are looked up behind it: opening a show works without.
        if (results.some((r) => !r.feedUrl)) {
          const fill = this.#fillFeeds(id, results).finally(() => this.#filling.delete(key));
          this.#filling.set(key, fill);
          void fill;
        }
        return keep ? last! : results;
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
    const known = new Map<string, string>(this.#found);
    for (const { id } of CHARTS) for (const r of this.#charts.get(this.#key(id))?.results ?? []) if (r.itunesId && r.feedUrl) known.set(r.itunesId, r.feedUrl);
    return results.map((r) => (r.feedUrl ? r : { ...r, feedUrl: known.get(r.itunesId ?? '') ?? '' }));
  }

  /**
   * Feed addresses for these Apple ids: one lookup for those no lookup is under way for, sharing
   * the ones under way. Each id answers for itself: a lookup that failed (or timed out) fails only
   * its own ids (in `failed`, with why); what another lookup found is kept.
   */
  async #lookup(ids: string[]): Promise<{ feeds: Map<string, string>; failed: Map<string, unknown> }> {
    const want = [...new Set(ids)];
    const fresh = want.filter((id) => !this.#looking.has(id));
    if (fresh.length) {
      const job = (async () => {
        const found = fromItunes(await this.#apple(`https://itunes.apple.com/lookup?id=${fresh.join(',')}&entity=podcast`, CHART_TIMEOUT_MS));
        const feeds = new Map(found.flatMap((r) => (r.itunesId && r.feedUrl ? [[r.itunesId, r.feedUrl] as const] : [])));
        // Kept at once: a card opened while another chart's lookup is still under way finds it.
        if (this.#fills) {
          for (const [show, url] of feeds) { this.#found.delete(show); this.#found.set(show, url); }
          for (const old of this.#found.keys()) { if (this.#found.size <= FOUND_KEPT) break; this.#found.delete(old); }
        }
        return feeds;
      })();
      for (const id of fresh) this.#looking.set(id, job);
      const done = () => { for (const id of fresh) if (this.#looking.get(id) === job) this.#looking.delete(id); };
      job.then(done, done);
    }
    const asked = new Map(want.map((id) => [id, this.#looking.get(id)!]));
    const jobs = [...new Set(asked.values())];
    const settled = new Map(jobs.map((job, i) => [job, i]));
    const outcomes = await Promise.allSettled(jobs);
    const feeds = new Map<string, string>();
    for (const o of outcomes) if (o.status === 'fulfilled') for (const [id, url] of o.value) if (url && !feeds.has(id)) feeds.set(id, url);
    const failed = new Map<string, unknown>();
    for (const [id, job] of asked) {
      const o = outcomes[settled.get(job)!]!;
      if (!feeds.has(id) && o.status === 'rejected') failed.set(id, o.reason);
    }
    return { feeds, failed };
  }

  /** Look up the chart's missing feed addresses and save it with them; the list it ends with. */
  async #fillFeeds(id: ChartId, results: PodcastSummary[]): Promise<PodcastSummary[]> {
    this.#fills++;
    try {
      return await this.#fill(id, results);
    } finally {
      if (--this.#fills === 0) this.#found.clear();
    }
  }

  async #fill(id: ChartId, results: PodcastSummary[]): Promise<PodcastSummary[]> {
    try {
      const missing = results.flatMap((r) => (!r.feedUrl && r.itunesId ? [r.itunesId] : []));
      const { feeds, failed } = await this.#lookup(missing);
      if (!feeds.size && !failed.size && missing.length > 5) return results; // an empty answer, not a page of feedless shows
      // Shows Apple lists without a public feed (subscriber-only ones) can't be played here: leave them out.
      // An address another chart found meanwhile counts too. A show whose lookup failed stays, with no
      // address yet: opening it looks again (and says so if Apple still can't be reached).
      const filled = this.#withKnownFeeds(results.map((r) => (r.feedUrl ? r : { ...r, feedUrl: feeds.get(r.itunesId!) ?? '' })))
        .filter((r) => r.feedUrl || failed.has(r.itunesId!));
      if (!filled.some((r) => r.feedUrl)) return this.#charts.get(this.#key(id))?.results ?? results;
      // (Never a chart without playable cards in place of one that has them: above.)
      this.#save(id, filled);
      return filled;
    } catch { return results; /* tried again with the next request */ }
  }

  /** The feed address of a chart entry that came without one. '' if Apple knows none. */
  async feedFor(id: string): Promise<string> {
    if (!itunesId(id)) return '';
    const [known] = this.#withKnownFeeds([{ feedUrl: '', itunesId: id, title: '', author: '', image: '', source: 'itunes' }]);
    if (known?.feedUrl) return known.feedUrl;
    // The chart's lookup for it is under way: its answer, not a second lookup.
    const saved = () => this.#withKnownFeeds([{ feedUrl: '', itunesId: id, title: '', author: '', image: '', source: 'itunes' }])[0]?.feedUrl || '';
    // A lookup that failed: one another chart's lookup saved meanwhile, else the failure (never "no feed").
    const { feeds, failed } = await this.#lookup([id]);
    const found = feeds.get(id);
    if (!found && failed.has(id)) { if (saved()) return saved(); throw failed.get(id); }
    // None found: one another chart's lookup saved meanwhile, if any.
    return found || saved();
  }

  // --- shows and episodes by guid (Home's rows from Nostr) ---

  /**
   * A show by its podcast:guid and one of its episodes by its guid, from Podcast Index (with a
   * key; Apple can't look up either). Null if it has no such show, or that show no such episode.
   * `stop` (the page has gone): both requests are dropped, and the second is never sent.
   */
  async episodeByGuid(guid: string, item: string, stop?: AbortSignal): Promise<GuidEpisode | null> {
    if (this.mode !== 'podcastindex') throw new NoPodcastIndexKey();
    if (!UUID.test(guid) || !validItemGuid(item)) return null;
    const key = `${guid.toLowerCase()}\n${item}`, now = this.#now();
    const kept = this.#byGuid.get(key);
    if (kept && now - kept.at < (kept.found ? BY_GUID_FOUND_S : BY_GUID_MISSING_S)) return kept.found;
    const feed = (await this.#pi(`/podcasts/byguid?guid=${encodeURIComponent(guid.toLowerCase())}`, undefined, BY_GUID_MAX_BYTES, stop) as { feed?: Record<string, unknown> } | null)?.feed;
    const listed = feed && !Array.isArray(feed) ? fromPodcastIndex({ feeds: [feed] })[0] : undefined;
    // Only what Home shows is kept, each piece short: a huge answer can't fill the server's memory.
    const show: PodcastSummary | undefined = listed && listed.feedUrl.length <= MAX_KEPT_URL && listed.image.length <= MAX_KEPT_URL
      ? { feedUrl: listed.feedUrl, title: listed.title.slice(0, MAX_KEPT_TEXT), author: listed.author.slice(0, MAX_KEPT_TEXT), image: listed.image, source: 'podcastindex', podcastGuid: guid.toLowerCase() }
      : undefined;
    let found: GuidEpisode | null = null;
    if (show && typeof feed!.id === 'number' && Number.isSafeInteger(feed!.id)) {
      stop?.throwIfAborted();
      const episode = (await this.#pi(`/episodes/byguid?guid=${encodeURIComponent(item)}&feedid=${feed!.id}`, undefined, BY_GUID_MAX_BYTES, stop) as { episode?: Record<string, unknown> } | null)?.episode;
      if (episode && !Array.isArray(episode) && str(episode.guid) === item.trim()) {
        const title = str(episode.title).slice(0, MAX_KEPT_TEXT);
        found = { show, episode: { guid: item, title: title || UNTITLED_EPISODE, ...(title ? {} : { untitled: true as const }) } };
      }
    }
    this.#byGuid.delete(key);
    this.#byGuid.set(key, { at: now, found });
    for (const k of this.#byGuid.keys()) { if (this.#byGuid.size <= BY_GUID_KEPT) break; this.#byGuid.delete(k); }
    return found;
  }

  // --- the Lightning shows ---

  /** The Lightning shows: the saved list at once (refreshed behind it when old), else fetched now. */
  async lightning(): Promise<PodcastSummary[]> {
    if (this.mode !== 'podcastindex') throw new NoPodcastIndexKey();
    const saved = this.#charts.get(LIGHTNING_KEY);
    if (!saved) return this.refreshLightning();
    if (Math.abs(this.#now() * 1000 - saved.at) > CHART_FRESH_MS) this.refreshLightning().catch(() => undefined);
    return saved.results;
  }

  /** Fetch the Lightning shows and save them; an empty answer keeps the last good list. */
  refreshLightning(): Promise<PodcastSummary[]> {
    let job = this.#refreshing.get(LIGHTNING_KEY);
    if (!job) {
      job = (async () => {
        const results = lightningShows(await this.#pi(`/podcasts/bytag?podcast-value&max=${LIGHTNING_POOL}`, CHART_TIMEOUT_MS), this.#now());
        if (!results.length) throw new Error('No Lightning shows came back');
        this.#charts.set(LIGHTNING_KEY, { at: this.#now() * 1000, results });
        return results;
      })().finally(() => this.#refreshing.delete(LIGHTNING_KEY));
      this.#refreshing.set(LIGHTNING_KEY, job);
    }
    return job;
  }
}
