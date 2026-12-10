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
const PROGRESS = 'progress:';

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
  /** Episodes of shows dropped from `episodes` that were started: still under Continue listening. */
  #started = $state.raw<Record<string, Episode>>({});
  #kv: KV;
  #load: FeedLoader;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Episodes whose progress has changed since it was last saved. */
  #unsaved = new Set<string>();

  constructor(kv: KV, load: FeedLoader = loadFeedViaServer) {
    this.#kv = kv;
    this.#load = load;
  }

  subscribedKeys = $derived(Object.keys(this.shows).sort((a, b) => this.shows[a]!.title.localeCompare(this.shows[b]!.title)));

  episodeIndex = $derived.by(() => {
    const map = new Map<string, Episode>(Object.entries(this.#started));
    for (const list of Object.values(this.episodes)) for (const e of list) map.set(e.id, e);
    for (const e of this.queue) if (!map.has(e.id)) map.set(e.id, e);
    return map;
  });

  newEpisodes = $derived(newEpisodes(this.episodes, this.subscribedKeys, this.progress));
  continueListening = $derived(inProgress(this.progress, this.episodeIndex));

  async load(): Promise<void> {
    const [shows, progress, old, queue] = await Promise.all([
      this.#kv.get<Record<string, Show>>('shows'),
      this.#kv.list<Progress>(PROGRESS),
      this.#kv.get<Record<string, Progress>>('progress'),
      this.#kv.get<Episode[]>('queue'),
    ]);
    this.shows = shows ?? {};
    this.progress = { ...old, ...progress };
    this.queue = queue ?? [];
    const lists: Record<string, Episode[]> = {};
    await Promise.all(Object.keys(this.shows).map(async (key) => { lists[key] = (await this.#kv.get<Episode[]>(`episodes:${key}`)) ?? []; }));
    this.episodes = lists;
    this.loaded = true;
    // Earlier versions kept all progress in one record, rewritten every few seconds: split it up.
    const drop = staleProgress(this.progress, (id) => this.episodeIndex.has(id), Date.now());
    for (const id of drop) delete this.progress[id];
    const split = Object.keys(old ?? {}).filter((id) => !progress[id] && this.progress[id]);
    await this.#kv.change(Object.fromEntries(split.map((id) => [PROGRESS + id, $state.snapshot(this.progress[id])])), [...drop.map((id) => PROGRESS + id), ...(old ? ['progress'] : [])]);
  }

  /** Keep the episodes of the last few shows looked at, not of every show ever opened. */
  #browse(show: Show): void {
    this.#browsed.delete(show.key);
    this.#browsed.set(show.key, show);
    const held = [...this.#browsed.keys()].filter((key) => !this.isSubscribed(key) && key in this.episodes);
    const drop = held.slice(0, Math.max(0, held.length - KEEP_BROWSED));
    if (!drop.length) return;
    const episodes = { ...this.episodes }, started = { ...this.#started };
    for (const key of drop) {
      for (const e of episodes[key]!) if (this.progress[e.id] && !this.progress[e.id]!.played) started[e.id] = $state.snapshot(e) as Episode;
      delete episodes[key];
    }
    this.#started = started;
    this.episodes = episodes;
  }

  isSubscribed(key: string): boolean {
    return key in this.shows;
  }

  show(key: string): Show | undefined {
    return this.shows[key] ?? this.#browsed.get(key);
  }

  /** Fetch a feed (for a show page), and keep it fresh if subscribed. */
  async openShow(feedUrl: string): Promise<ParsedFeed> {
    const parsed = await this.#load(feedUrl);
    if (this.isSubscribed(parsed.show.key)) await this.#store(parsed);
    else {
      this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
      this.#browse(parsed.show);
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
  }

  /** `saveShows`: false when the caller saves the list of shows itself, once for many. */
  async #store(parsed: ParsedFeed, saveShows = true): Promise<void> {
    this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
    delete this.stale[parsed.show.key];
    if (this.isSubscribed(parsed.show.key)) {
      this.shows = { ...this.shows, [parsed.show.key]: parsed.show };
      if (saveShows) await this.#kv.set('shows', $state.snapshot(this.shows));
      // A show page hands over reactive state, which IndexedDB cannot store: save plain data.
      await this.#kv.set(`episodes:${parsed.show.key}`, $state.snapshot(parsed.episodes));
    }
  }

  /** Fetch every subscribed feed again (four at a time). Failures leave the old episodes. */
  async refreshAll(): Promise<{ failed: string[] }> {
    if (this.refreshing) return { failed: [] };
    this.refreshing = true;
    const failed: string[] = [];
    try {
      await pool(Object.keys(this.shows), 4, async (key) => {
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
    this.progress[episode.id] = recordProgress(this.progress[episode.id], position, duration || episode.duration, Date.now());
    this.#saveSoon(episode.id);
  }

  markPlayed(episode: Episode, played: boolean): void {
    this.progress[episode.id] = setPlayed(this.progress[episode.id], played, Date.now());
    if (played) this.removeFromQueue(episode.id);
    this.#saveSoon(episode.id, 0);
  }

  /** Save this episode's progress (and any other that is waiting) shortly; nothing else is written. */
  #saveSoon(id: string, delay = 4000): void {
    this.#unsaved.add(id);
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      const save = Object.fromEntries([...this.#unsaved].filter((key) => this.progress[key]).map((key) => [PROGRESS + key, $state.snapshot(this.progress[key])]));
      this.#unsaved.clear();
      void this.#kv.change(save);
    }, delay);
  }

  // --- up next ---

  addToQueue(episode: Episode, position: 'next' | 'last' = 'last'): void {
    this.queue = enqueue(this.queue, $state.snapshot(episode) as Episode, position);
    void this.#kv.set('queue', $state.snapshot(this.queue));
  }

  removeFromQueue(id: string): void {
    if (!this.queue.some((e) => e.id === id)) return;
    this.queue = dequeue(this.queue, id);
    void this.#kv.set('queue', $state.snapshot(this.queue));
  }

  moveInQueue(id: string, delta: -1 | 1): void {
    this.queue = moveInQueue(this.queue, id, delta);
    void this.#kv.set('queue', $state.snapshot(this.queue));
  }

  isQueued(id: string): boolean {
    return this.queue.some((e) => e.id === id);
  }
}
