/**
 * The listener's library: subscriptions, their episodes, listening progress and the up-next
 * queue. Kept in this app's browser profile (IndexedDB), so it survives restarts.
 */
import { api } from '../api.ts';
import { parseFeed, type ParsedFeed } from '../feed/parse.ts';
import { feedGuidOf } from '../feed/payment-details.ts';
import type { OpmlFeed } from '../feed/opml.ts';
import type { KV } from '../kv.ts';
import type { Episode, Progress, Show } from '../types.ts';
import { dequeue, enqueue, inProgress, isPartHeard, KEEP_STARTED, moveInQueue, newEpisodes, recordProgress, setPlayed, staleProgress } from './core.ts';

/** Shows looked at but not subscribed to: the last few keep their episodes in memory. */
export const KEEP_BROWSED = 5;
const PROGRESS = 'progress:';
const STARTED = 'started:';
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
 * from (https only) and its podcast:guid, read strictly by the same reader a boost uses. The
 * library pins the show's identity from the first such read (see #pin).
 */
export const loadFeedViaServer: FeedLoader = async (feedUrl) => {
  const { text, finalUrl } = await api.fetchFeed(feedUrl);
  const parsed = parseFeed(text, feedUrl);
  if (finalUrl.startsWith('https://')) parsed.show.finalUrl = finalUrl;
  const feedGuid = feedGuidOf(text);
  if (feedGuid) parsed.show.feedGuid = feedGuid;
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
    const [shows, progress, old, queue, started] = await Promise.all([
      this.#kv.get<Record<string, Show>>('shows'),
      this.#kv.list<Progress>(PROGRESS),
      this.#kv.get<Record<string, Progress>>('progress'),
      this.#kv.get<Episode[]>('queue'),
      this.#kv.list<Started>(STARTED),
    ]);
    this.shows = shows ?? {};
    this.progress = { ...old, ...progress };
    this.queue = queue ?? [];
    this.#started = started;
    this.#trimStarted();
    const lists: Record<string, Episode[]> = {};
    await Promise.all(Object.keys(this.shows).map(async (key) => { lists[key] = (await this.#kv.get<Episode[]>(`episodes:${key}`)) ?? []; }));
    this.episodes = lists;
    for (const e of this.continueListening) this.#keepStarted(e); // earlier versions did not keep all of them
    this.loaded = true;
    // Earlier versions kept all progress in one record, rewritten every few seconds: split it up.
    const drop = staleProgress(this.progress, (id) => this.episodeIndex.has(id), Date.now());
    for (const id of drop) delete this.progress[id];
    const split = Object.keys(old ?? {}).filter((id) => !progress[id] && this.progress[id]);
    await this.#kv.change(Object.fromEntries(split.map((id) => [PROGRESS + id, $state.snapshot(this.progress[id])])), [...drop.map((id) => PROGRESS + id), ...(old ? ['progress'] : [])]);
    await this.flush();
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

  /**
   * The show's identity is pinned the first time it is read (an older show: the first time this
   * version reads it), and no later read changes it. A read from another address, or with another
   * podcast:guid where both have one, marks the show moved (for good: tips are off for it). Every
   * episode of every read is stamped with the pinned identity, never with this read's.
   */
  #pin(parsed: ParsedFeed): ParsedFeed {
    const { show } = parsed, before = this.show(show.key);
    const read = { ...(show.finalUrl ? { finalUrl: show.finalUrl } : {}), ...(show.feedGuid ? { feedGuid: show.feedGuid } : {}) };
    const pinned = before?.pinned ?? (read.finalUrl ? read : undefined);
    const moved = !!before?.moved || (!!before?.pinned && (before.pinned.finalUrl !== read.finalUrl
      || (!!before.pinned.feedGuid && !!read.feedGuid && before.pinned.feedGuid !== read.feedGuid)));
    if (pinned) show.pinned = { ...pinned };
    if (moved) show.moved = true;
    for (const episode of parsed.episodes) {
      if (pinned) episode.feed = { ...pinned };
      else delete episode.feed;
    }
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
