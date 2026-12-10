/**
 * The listener's library: subscriptions, their episodes, listening progress and the up-next
 * queue. Kept in this app's browser profile (IndexedDB), so it survives restarts.
 */
import { api } from '../api.ts';
import { parseFeed, type ParsedFeed } from '../feed/parse.ts';
import type { OpmlFeed } from '../feed/opml.ts';
import type { KV } from '../kv.ts';
import type { Episode, Progress, Show } from '../types.ts';
import { dequeue, enqueue, inProgress, moveInQueue, newEpisodes, recordProgress, setPlayed, staleProgress } from './core.ts';

/** Shows looked at but not subscribed to: the last few keep their episodes in memory. */
export const KEEP_BROWSED = 5;
/** Started episodes of shows not subscribed to: their details are kept for this many, the latest. */
export const KEEP_STARTED = 30;
const PROGRESS = 'progress:';
const STARTED = 'started:';
/** After a failed save. */
const SAVE_RETRY_MS = 30_000;

/** An episode under Continue listening whose show isn't subscribed to, with what its card needs. */
interface Started {
  episode: Episode;
  show?: Show;
}

export type FeedLoader = (feedUrl: string) => Promise<ParsedFeed>;

export const loadFeedViaServer: FeedLoader = async (feedUrl) => parseFeed(await api.fetchText(feedUrl), feedUrl);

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
  /** Started episodes of shows not subscribed to, by id: Continue listening has them after a restart too. */
  #started = $state.raw<Record<string, Started>>({});
  #kv: KV;
  #load: FeedLoader;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** What has changed since it was last saved, by episode id. It stays here until a save succeeds. */
  #unsaved = { progress: new Set<string>(), started: new Set<string>(), queue: false };
  /** Episodes whose id changed while they were open somewhere (see #carryOver): old id → new id. */
  #renamed = new Map<string, string>();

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

  /** Keep an episode's details for as long as it is started and not finished, unless its show is subscribed to. */
  #keepStarted(episode: Episode): void {
    const progress = this.progress[episode.id], kept = episode.id in this.#started;
    const wanted = !!progress && !progress.played && !this.isSubscribed(episode.showKey);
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
    const at = (id: string) => { const p = this.progress[id]; return p && !p.played ? p.updatedAt : 0; };
    const ids = Object.keys(this.#started).sort((a, b) => at(b) - at(a));
    for (const id of ids.filter((id, i) => !at(id) || i >= KEEP_STARTED)) this.#dropStarted(id);
  }

  /**
   * A feed was read again, and some episodes have another id although their audio address is the
   * same (an id garbled by the wrong character set is now right, say). Their progress and their
   * place in Up next go with them.
   */
  #carryOver(showKey: string, next: Episode[]): void {
    const old = new Map<string, Episode>();
    for (const e of [...(this.episodes[showKey] ?? []), ...this.queue, ...Object.values(this.#started).map((s) => s.episode)]) if (e.showKey === showKey) old.set(e.id, e);
    const now = new Set(next.map((e) => e.id));
    const byAudio = (list: Iterable<Episode>) => {
      const map = new Map<string, Episode | null>(); // null: more than one has it, so it says nothing
      for (const e of list) map.set(e.enclosure.url, map.has(e.enclosure.url) ? null : e);
      return map;
    };
    const before = byAudio(old.values()), after = byAudio(next);
    for (const [url, from] of before) {
      const to = after.get(url);
      if (!from || !to || now.has(from.id) || old.has(to.id)) continue;
      this.#renamed.set(from.id, to.id);
      const progress = this.progress[from.id];
      if (progress) {
        this.progress[to.id] ??= progress;
        delete this.progress[from.id];
        this.#unsaved.progress.add(from.id).add(to.id);
      }
      if (from.id in this.#started) this.#dropStarted(from.id);
      this.#keepStarted(to);
      if (this.isQueued(from.id)) {
        this.queue = this.queue.map((e) => (e.id === from.id ? ($state.snapshot(to) as Episode) : e));
        this.#unsaved.queue = true;
      }
    }
  }

  isSubscribed(key: string): boolean {
    return key in this.shows;
  }

  show(key: string): Show | undefined {
    return this.shows[key] ?? this.#browsed.get(key) ?? Object.values(this.#started).find((s) => s.episode.showKey === key)?.show;
  }

  /** Fetch a feed (for a show page), and keep it fresh if subscribed. */
  async openShow(feedUrl: string): Promise<ParsedFeed> {
    const parsed = await this.#load(feedUrl);
    if (this.isSubscribed(parsed.show.key)) await this.#store(parsed);
    else {
      this.#browsed.set(parsed.show.key, parsed.show);
      this.#carryOver(parsed.show.key, parsed.episodes);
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
    if (removed) {
      this.#browse(removed);
      for (const e of this.episodes[key] ?? []) this.#keepStarted(e);
    }
    await this.#kv.set('shows', $state.snapshot(this.shows));
    await this.#kv.del(`episodes:${key}`);
    await this.flush();
  }

  /** `saveShows`: false when the caller saves the list of shows itself, once for many. */
  async #store(parsed: ParsedFeed, saveShows = true): Promise<void> {
    this.#carryOver(parsed.show.key, parsed.episodes);
    this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
    // Saved before the new list is: the old ids are still known if the power goes in between.
    await this.flush();
    delete this.stale[parsed.show.key];
    if (this.isSubscribed(parsed.show.key)) {
      this.shows = { ...this.shows, [parsed.show.key]: parsed.show };
      if (saveShows) await this.#kv.set('shows', $state.snapshot(this.shows));
      // A show page hands over reactive state, which IndexedDB cannot store: save plain data.
      await this.#kv.set(`episodes:${parsed.show.key}`, $state.snapshot(parsed.episodes));
    }
  }

  /** Fetch every subscribed feed again (four at a time). Failures leave the old episodes. */
  async refreshAll(keys = Object.keys(this.shows)): Promise<{ failed: string[] }> {
    if (this.refreshing) return { failed: [] };
    this.refreshing = true;
    const failed: string[] = [];
    try {
      await pool(keys.filter((key) => this.isSubscribed(key)), 4, async (key) => {
        try {
          const parsed = await this.#load(key);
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
      try { await this.subscribe(await this.#load(feed.feedUrl)); added++; } catch { failed.push(feed.title); }
      onProgress?.(++done, todo.length);
    });
    return { added, failed };
  }

  // --- progress ---

  updateProgress(episode: Episode, position: number, duration: number): void {
    const id = this.#renamed.get(episode.id) ?? episode.id;
    this.progress[id] = recordProgress(this.progress[id], position, duration || episode.duration, Date.now());
    this.#keepStarted(id === episode.id ? episode : { ...episode, id });
    this.#unsaved.progress.add(id);
    this.#saveSoon();
  }

  /** Played, and out of Up next: saved together, so neither can be lost without the other. */
  markPlayed(episode: Episode, played: boolean): void {
    const id = this.#renamed.get(episode.id) ?? episode.id;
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

  /** Save what has changed now (paused, or the page is going away). What could not be saved is tried again later. */
  async flush(): Promise<void> {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    const going = this.#unsaved;
    if (!going.progress.size && !going.started.size && !going.queue) return;
    this.#unsaved = { progress: new Set(), started: new Set(), queue: false };
    const save: Record<string, unknown> = {}, remove: string[] = [];
    const put = (key: string, value: unknown) => { if (value) save[key] = $state.snapshot(value); else remove.push(key); };
    for (const id of going.progress) put(PROGRESS + id, this.progress[id]);
    for (const id of going.started) put(STARTED + id, this.#started[id]);
    if (going.queue) save.queue = $state.snapshot(this.queue);
    try { await this.#kv.change(save, remove); } catch {
      for (const id of going.progress) this.#unsaved.progress.add(id);
      for (const id of going.started) this.#unsaved.started.add(id);
      this.#unsaved.queue ||= going.queue;
      this.#saveSoon(SAVE_RETRY_MS);
    }
  }

  // --- up next ---

  #setQueue(queue: Episode[]): void {
    if (queue === this.queue) return;
    this.queue = queue;
    this.#unsaved.queue = true;
  }

  addToQueue(episode: Episode, position: 'next' | 'last' = 'last'): void {
    this.#setQueue(enqueue(this.queue, $state.snapshot(episode) as Episode, position));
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
