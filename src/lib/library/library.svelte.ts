/**
 * The listener's library: subscriptions, their episodes, listening progress and the up-next
 * queue. Kept in this app's browser profile (IndexedDB), so it survives restarts.
 */
import { api } from '../api.ts';
import { parseFeed, type ParsedFeed } from '../feed/parse.ts';
import type { FeedPin } from '../feed/payment-details.ts';
import type { OpmlFeed } from '../feed/opml.ts';
import type { KV } from '../kv.ts';
import type { Episode, Progress, Show } from '../types.ts';
import { dequeue, enqueue, inProgress, isPartHeard, KEEP_STARTED, moveInQueue, newEpisodes, recordProgress, setPlayed, staleProgress } from './core.ts';

/** Shows looked at but not subscribed to: the last few keep their episodes in memory. */
export const KEEP_BROWSED = 5;
const PROGRESS = 'progress:';
const STARTED = 'started:';
/** The shows' pinned feed identities, saved apart from the shows (see #observe). */
const PINS = 'pins';
/** What a read says of a feed's identity. */
export interface FeedRead { finalUrl?: string; feedGuid?: string }
/** After a failed save. */
const SAVE_RETRY_MS = 30_000;

/** An episode under Continue listening, with what its card needs, whatever happens to its show or its feed. */
interface Started {
  episode: Episode;
  show?: Show;
}

export type FeedLoader = (feedUrl: string) => Promise<ParsedFeed>;

/**
 * A feed through the server, with what this read says of its identity: where it was finally read
 * from (https only) and its strict podcast:guid (read inside the one size-bounded parse). The
 * library pins the show's identity from the first such read (see #observe).
 */
export const loadFeedViaServer: FeedLoader = async (feedUrl) => {
  const { text, finalUrl } = await api.fetchFeed(feedUrl);
  const parsed = parseFeed(text, feedUrl);
  if (finalUrl.startsWith('https://')) parsed.show.finalUrl = finalUrl;
  return parsed;
};

/** Run `fn` over `items`, `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

export class Library {
  shows = $state<Record<string, Show>>({});
  episodes = $state<Record<string, Episode[]>>({});
  progress = $state<Record<string, Progress>>({});
  queue = $state<Episode[]>([]);
  refreshing = $state(false);
  loaded = $state(false);
  /** Shows whose feed did not answer (or was not a feed) last time, for the Library to say so. */
  stale = $state<Record<string, true>>({});
  /**
   * Each show's feed identity, pinned when it is first read and kept apart from the show (a
   * refresh replaces the show, never this), for as long as the show is subscribed or any saved
   * episode (Up next, Continue listening, progress) is one of its.
   */
  pins = $state<Record<string, FeedPin>>({});

  /** Shows seen while browsing (not subscribed): kept for this session only. The latest is last. */
  #browsed = new Map<string, Show>();
  /** Part-heard episodes, by id: feeds drop old episodes, and shows looked at are forgotten. */
  #started = $state.raw<Record<string, Started>>({});
  #kv: KV;
  #load: FeedLoader;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** What has changed since it was last saved, by episode id. It stays here until a save succeeds. */
  #unsaved = { progress: new Set<string>(), started: new Set<string>(), queue: false };
  /** Feeds being fetched: whoever asks for one meanwhile gets the same answer. */
  #fetching = new Map<string, Promise<ParsedFeed>>();

  constructor(kv: KV, load: FeedLoader = loadFeedViaServer) {
    this.#kv = kv;
    this.#load = load;
  }

  subscribedKeys = $derived(Object.keys(this.shows).sort((a, b) => this.shows[a]!.title.localeCompare(this.shows[b]!.title)));

  episodeIndex = $derived.by(() => {
    const map = new Map<string, Episode>(Object.entries(this.#started).map(([id, s]) => [id, s.episode]));
    for (const list of Object.values(this.episodes)) for (const e of list) map.set(e.id, e);
    for (const e of this.queue) if (!map.has(e.id)) map.set(e.id, e);
    return map;
  });

  newEpisodes = $derived(newEpisodes(this.episodes, this.subscribedKeys, this.progress));
  continueListening = $derived(inProgress(this.progress, this.episodeIndex));

  async load(): Promise<void> {
    const [shows, progress, old, queue, started, pins] = await Promise.all([
      this.#kv.get<Record<string, Show>>('shows'),
      this.#kv.list<Progress>(PROGRESS),
      this.#kv.get<Record<string, Progress>>('progress'),
      this.#kv.get<Episode[]>('queue'),
      this.#kv.list<Started>(STARTED),
      this.#kv.get<Record<string, FeedPin>>(PINS),
    ]);
    this.shows = shows ?? {};
    this.progress = { ...old, ...progress };
    this.queue = queue ?? [];
    this.#started = started;
    this.#trimStarted();
    const lists: Record<string, Episode[]> = {};
    await Promise.all(Object.keys(this.shows).map(async (key) => { lists[key] = (await this.#kv.get<Episode[]>(`episodes:${key}`)) ?? []; }));
    this.episodes = lists;
    this.pins = pins ?? this.#upgradePins(started);
    this.#prunePins();
    void this.#savePins();
    for (const e of this.continueListening) this.#keepStarted(e); // earlier versions did not keep all of them
    this.loaded = true;
    // Earlier versions kept all progress in one record, rewritten every few seconds: split it up.
    const drop = staleProgress(this.progress, (id) => this.episodeIndex.has(id), Date.now());
    for (const id of drop) delete this.progress[id];
    const split = Object.keys(old ?? {}).filter((id) => !progress[id] && this.progress[id]);
    await this.#kv.change(Object.fromEntries(split.map((id) => [PROGRESS + id, $state.snapshot(this.progress[id])])), [...drop.map((id) => PROGRESS + id), ...(old ? ['progress'] : [])]);
    await this.flush();
  }

  // --- the shows' pinned identities ---

  /** A show's pin: none for a show never read here, nor for one an older version saved without its address. */
  pin(key: string): FeedPin | undefined {
    return this.pins[key];
  }

  /**
   * The first start of this version: pins from what was saved, never from a fresh read (a
   * subscription that now leads elsewhere would pin the wrong feed). A show pinned by a test
   * version (`pinned`, strict) keeps that pin and whether it had moved. Otherwise the address its
   * show or a saved episode copy was finally read from, with no guid: earlier copies' guids came
   * from a lenient reader, so the guid is not known yet. With nothing saved, a pin that knows no
   * address: no read fills it; only the owner can, confirming the feed in Boost (confirmPin).
   */
  #upgradePins(started: Record<string, Started>): Record<string, FeedPin> {
    type Old = Show & { pinned?: { finalUrl?: string; feedGuid?: string }; moved?: true };
    const now = Date.now(), pins: Record<string, FeedPin> = {};
    const copies = [...this.queue, ...Object.values(started).map((s) => s.episode), ...Object.values(this.episodes).flat()];
    const oldShows = new Map<string, Old>();
    for (const s of Object.values(started)) if (s.show) oldShows.set(s.show.key, s.show as Old);
    for (const [key, show] of Object.entries(this.shows)) oldShows.set(key, show as Old);
    for (const key of new Set([...oldShows.keys(), ...copies.map((e) => e.showKey)])) {
      const show = oldShows.get(key);
      const https = (u?: string) => (u?.startsWith('https://') ? u : undefined);
      if (https(show?.pinned?.finalUrl)) {
        pins[key] = { finalUrl: show!.pinned!.finalUrl!, ...(show!.pinned!.feedGuid ? { feedGuid: show!.pinned!.feedGuid } : {}), ...(show!.moved ? { moved: true as const } : {}), firstSeen: now };
        continue;
      }
      const finalUrl = https(show?.finalUrl) ?? copies.map((e) => (e.showKey === key ? https(e.feed?.finalUrl) : undefined)).find(Boolean);
      // No address saved: a pin that knows none, so no read can make one (see subscribe).
      pins[key] = finalUrl ? { finalUrl, firstSeen: now } : { firstSeen: now };
    }
    return pins;
  }

  /** Is any saved episode one of this show's? */
  #referred(key: string): boolean {
    const prefix = `${key}\u0001`;
    return this.queue.some((e) => e.showKey === key) || Object.values(this.#started).some((s) => s.episode.showKey === key)
      || Object.keys(this.progress).some((id) => id.startsWith(prefix));
  }

  /** Forget the pins of shows nothing refers to any more. */
  #prunePins(): void {
    const keep = Object.entries(this.pins).filter(([key]) => this.isSubscribed(key) || this.#referred(key));
    if (keep.length !== Object.keys(this.pins).length) this.pins = Object.fromEntries(keep);
  }

  async #savePins(): Promise<void> {
    try { await this.#kv.set(PINS, $state.snapshot(this.pins)); } catch { /* saved with the next change */ }
  }

  /**
   * What a read said of a show's feed, held against its pin. No pin yet: this read makes it
   * (only a library read, `create`, and only from an https address). A pin with no guid takes the
   * first strict guid read at its address. A read from another address, or with another guid,
   * marks the show moved, for good (tips are off for it). Nothing else ever changes a pin. Says
   * whether this read is the pinned feed.
   */
  observe(key: string, read: FeedRead, create = false): boolean {
    const pin = this.pins[key];
    if (!pin) {
      if (!create || !read.finalUrl?.startsWith('https://')) return false;
      this.pins = { ...this.pins, [key]: { finalUrl: read.finalUrl, ...(read.feedGuid ? { feedGuid: read.feedGuid } : {}), firstSeen: Date.now() } };
      void this.#savePins();
      return true;
    }
    if (pin.moved || !pin.finalUrl) return false;
    let next: FeedPin | undefined;
    if (read.finalUrl !== pin.finalUrl || (pin.feedGuid && read.feedGuid && read.feedGuid !== pin.feedGuid)) next = { ...pin, moved: true };
    else if (!pin.feedGuid && read.feedGuid) next = { ...pin, feedGuid: read.feedGuid };
    if (next) {
      this.pins = { ...this.pins, [key]: next };
      void this.#savePins();
    }
    return !next?.moved;
  }

  /**
   * The owner confirmed a read (Boost's own) as the show's feed: the pin, for a show with no
   * address pinned. Never for a moved show, and never over a pin that knows its address.
   */
  confirmPin(key: string, read: FeedRead): boolean {
    const pin = this.pins[key];
    if (pin?.moved || pin?.finalUrl || !read.finalUrl?.startsWith('https://')) return false;
    this.pins = { ...this.pins, [key]: { finalUrl: read.finalUrl, ...(read.feedGuid ? { feedGuid: read.feedGuid } : {}), firstSeen: Date.now() } };
    void this.#savePins();
    return true;
  }

  /** Keep the episodes of the last few shows looked at, not of every show ever opened. */
  #browse(show: Show): void {
    this.#browsed.delete(show.key);
    this.#browsed.set(show.key, show);
    const held = [...this.#browsed.keys()].filter((key) => !this.isSubscribed(key));
    const drop = held.slice(0, Math.max(0, held.length - KEEP_BROWSED));
    if (!drop.length) return;
    const episodes = { ...this.episodes };
    for (const key of drop) {
      for (const e of episodes[key] ?? []) this.#keepStarted(e);
      delete episodes[key];
      // Its name is still wanted if one of its episodes is waiting in Up next.
      if (!this.queue.some((e) => e.showKey === key)) this.#browsed.delete(key);
    }
    this.episodes = episodes;
  }

  /** Keep an episode's details for as long as it is part-heard. */
  #keepStarted(episode: Episode): void {
    const kept = episode.id in this.#started, wanted = isPartHeard(this.progress[episode.id]);
    if (wanted === kept) return;
    if (wanted) this.#started = { ...this.#started, [episode.id]: $state.snapshot({ episode, show: this.show(episode.showKey) }) as Started };
    else this.#dropStarted(episode.id);
    this.#unsaved.started.add(episode.id);
    if (wanted) this.#trimStarted();
  }

  #dropStarted(id: string): void {
    const { [id]: _gone, ...rest } = this.#started;
    this.#started = rest;
    this.#unsaved.started.add(id);
  }

  /** Only what is really under way, and only the latest. */
  #trimStarted(): void {
    const at = (id: string) => (isPartHeard(this.progress[id]) ? this.progress[id]!.updatedAt : 0);
    const ids = Object.keys(this.#started).sort((a, b) => at(b) - at(a));
    for (const id of ids.filter((id, i) => !at(id) || i >= KEEP_STARTED)) this.#dropStarted(id);
  }

  /**
   * A feed was read again: what is kept of its episodes follows it. A started one may be leaving
   * the list now, and its audio address may be new (some hosts' addresses expire). An episode is
   * its id and nothing else: one with another id is another episode, however alike (a news
   * bulletin has the same audio address every day).
   */
  #follow(showKey: string, next: Episode[]): void {
    for (const e of this.episodes[showKey] ?? []) this.#keepStarted(e);
    // A read of another feed than the pinned one (the show has moved) rewrites no saved copy.
    if (this.#otherRead.has(next)) return;
    const latest = new Map(next.map((e) => [e.id, e]));
    const changed = (old: Episode): Episode | undefined => {
      const now = latest.get(old.id);
      return now && JSON.stringify(now) !== JSON.stringify(old) ? ($state.snapshot(now) as Episode) : undefined;
    };
    for (const [id, kept] of Object.entries(this.#started)) {
      const episode = changed(kept.episode);
      if (!episode) continue;
      this.#started = { ...this.#started, [id]: { ...kept, episode } };
      this.#unsaved.started.add(id);
    }
    if (this.queue.some(changed)) this.#setQueue(this.queue.map((e) => changed(e) ?? e));
  }

  /** The episode as its feed last had it: what a button, a dialog or Up next holds may be older. */
  latest(episode: Episode): Episode {
    return this.episodeIndex.get(episode.id) ?? episode;
  }

  isSubscribed(key: string): boolean {
    return key in this.shows;
  }

  show(key: string): Show | undefined {
    return this.shows[key] ?? this.#browsed.get(key) ?? Object.values(this.#started).find((s) => s.episode.showKey === key)?.show;
  }

  /** Episode lists from reads that aren't the pinned feed (it has moved): they update no saved copy (#follow). */
  #otherRead = new WeakSet<Episode[]>();

  /** A read, held against the show's pin (see observe). */
  #pin(parsed: ParsedFeed): ParsedFeed {
    const { show } = parsed;
    const same = this.observe(show.key, { finalUrl: show.finalUrl, feedGuid: show.feedGuid }, true);
    if (!same && this.pins[show.key]?.finalUrl) this.#otherRead.add(parsed.episodes);
    return parsed;
  }

  #fetch(feedUrl: string): Promise<ParsedFeed> {
    let fetching = this.#fetching.get(feedUrl);
    if (!fetching) {
      fetching = this.#load(feedUrl).then((parsed) => this.#pin(parsed)).finally(() => this.#fetching.delete(feedUrl));
      this.#fetching.set(feedUrl, fetching);
    }
    return fetching;
  }

  /** Fetch a feed (for a show page), and keep it fresh if subscribed. */
  async openShow(feedUrl: string): Promise<ParsedFeed> {
    const parsed = await this.#fetch(feedUrl);
    if (this.isSubscribed(parsed.show.key)) await this.#store(parsed);
    else {
      this.#browsed.set(parsed.show.key, parsed.show);
      this.#follow(parsed.show.key, parsed.episodes);
      this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
      this.#browse(parsed.show);
      await this.flush();
    }
    return parsed;
  }

  async subscribe(parsed: ParsedFeed): Promise<void> {
    this.shows = { ...this.shows, [parsed.show.key]: parsed.show };
    await this.#kv.set('shows', $state.snapshot(this.shows));
    await this.#store(parsed);
  }

  async unsubscribe(key: string): Promise<void> {
    const { [key]: removed, ...rest } = this.shows;
    this.shows = rest;
    delete this.stale[key];
    if (removed) this.#browse(removed);
    this.#prunePins();
    void this.#savePins();
    await this.#kv.set('shows', $state.snapshot(this.shows));
    await this.#kv.del(`episodes:${key}`);
    await this.flush();
  }

  /** `saveShows`: false when the caller saves the list of shows itself, once for many. */
  async #store(parsed: ParsedFeed, saveShows = true): Promise<void> {
    const key = parsed.show.key, subscribed = this.isSubscribed(key);
    this.#follow(key, parsed.episodes);
    this.episodes = { ...this.episodes, [key]: parsed.episodes };
    if (subscribed) this.shows = { ...this.shows, [key]: parsed.show };
    // One save: the new list, and what is kept of the episodes that are no longer in it.
    // (A show page hands over reactive state, which IndexedDB cannot store: flush saves plain data.)
    await this.flush(subscribed ? { [`episodes:${key}`]: parsed.episodes, ...(saveShows ? { shows: this.shows } : {}) } : {});
    delete this.stale[key];
  }

  /** Fetch every subscribed feed again (four at a time). Failures leave the old episodes. */
  async refreshAll(keys = Object.keys(this.shows)): Promise<{ failed: string[] }> {
    if (this.refreshing) return { failed: [] };
    this.refreshing = true;
    const failed: string[] = [];
    try {
      await pool(keys.filter((key) => this.isSubscribed(key)), 4, async (key) => {
        try {
          const parsed = await this.#fetch(key);
          if (this.isSubscribed(key)) await this.#store(parsed, false); // unsubscribed meanwhile: leave it be
        } catch { if (!this.isSubscribed(key)) return; failed.push(this.shows[key]!.title); this.stale[key] = true; }
      });
      if (Object.keys(this.shows).length) await this.#kv.set('shows', $state.snapshot(this.shows));
    } finally {
      this.refreshing = false;
    }
    return { failed };
  }

  /** Subscribe to every feed in an OPML list that isn't already in the library. */
  async importOpml(feeds: OpmlFeed[], onProgress?: (done: number, total: number) => void): Promise<{ added: number; failed: string[] }> {
    const todo = feeds.filter((f) => !this.isSubscribed(f.feedUrl));
    const failed: string[] = [];
    let added = 0, done = 0;
    await pool(todo, 4, async (feed) => {
      try { await this.subscribe(await this.#fetch(feed.feedUrl)); added++; } catch { failed.push(feed.title); }
      onProgress?.(++done, todo.length);
    });
    return { added, failed };
  }

  // --- progress ---

  updateProgress(episode: Episode, position: number, duration: number): void {
    const { id } = episode;
    this.progress[id] = recordProgress(this.progress[id], position, duration || episode.duration, Date.now());
    this.#keepStarted(this.latest(episode));
    this.#unsaved.progress.add(id);
    this.#saveSoon();
  }

  /** Played, and out of Up next: saved together, so neither can be lost without the other. */
  markPlayed(episode: Episode, played: boolean): void {
    const { id } = episode;
    this.progress[id] = setPlayed(this.progress[id], played, Date.now());
    this.#unsaved.progress.add(id);
    if (id in this.#started) this.#dropStarted(id);
    if (played) this.#setQueue(dequeue(this.queue, id));
    void this.flush();
  }

  /** Save in a second (the player reports every five): only what has changed is written. */
  #saveSoon(delay = 1000): void {
    this.#saveTimer ??= setTimeout(() => void this.flush(), delay);
  }

  /**
   * Save what has changed now (paused, or the page is going away). What could not be saved is
   * tried again later. `more` is saved with it, all or nothing; if that fails the caller is told.
   */
  async flush(more: Record<string, unknown> = {}): Promise<void> {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    const going = this.#unsaved;
    if (!going.progress.size && !going.started.size && !going.queue && !Object.keys(more).length) return;
    this.#unsaved = { progress: new Set(), started: new Set(), queue: false };
    const save = $state.snapshot(more) as Record<string, unknown>, remove: string[] = [];
    const put = (key: string, value: unknown) => { if (value) save[key] = $state.snapshot(value); else remove.push(key); };
    for (const id of going.progress) put(PROGRESS + id, this.progress[id]);
    for (const id of going.started) put(STARTED + id, this.#started[id]);
    if (going.queue) save.queue = $state.snapshot(this.queue);
    try { await this.#kv.change(save, remove); } catch (e) {
      for (const id of going.progress) this.#unsaved.progress.add(id);
      for (const id of going.started) this.#unsaved.started.add(id);
      this.#unsaved.queue ||= going.queue;
      this.#saveSoon(SAVE_RETRY_MS);
      if (Object.keys(more).length) throw e;
    }
  }

  // --- up next ---

  #setQueue(queue: Episode[]): void {
    if (queue === this.queue) return;
    this.queue = queue;
    this.#unsaved.queue = true;
  }

  addToQueue(episode: Episode, position: 'next' | 'last' = 'last'): void {
    this.#setQueue(enqueue(this.queue, $state.snapshot(this.latest(episode)) as Episode, position));
    void this.flush();
  }

  removeFromQueue(id: string): void {
    if (!this.isQueued(id)) return;
    this.#setQueue(dequeue(this.queue, id));
    void this.flush();
  }

  moveInQueue(id: string, delta: -1 | 1): void {
    this.#setQueue(moveInQueue(this.queue, id, delta));
    void this.flush();
  }

  isQueued(id: string): boolean {
    return this.queue.some((e) => e.id === id);
  }
}
