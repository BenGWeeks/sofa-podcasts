/**
 * The listener's library: subscriptions, their episodes, listening progress and the up-next
 * queue. Kept in this app's browser profile (IndexedDB), so it survives restarts.
 */
import { api } from '../api.ts';
import { parseFeed, type ParsedFeed } from '../feed/parse.ts';
import type { OpmlFeed } from '../feed/opml.ts';
import type { KV } from '../kv.ts';
import type { Episode, Progress, Show } from '../types.ts';
import { dequeue, enqueue, inProgress, moveInQueue, newEpisodes, recordProgress, setPlayed } from './core.ts';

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

  /** Shows seen while browsing (not subscribed): kept for this session only. */
  #browsed = new Map<string, Show>();
  #kv: KV;
  #load: FeedLoader;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(kv: KV, load: FeedLoader = loadFeedViaServer) {
    this.#kv = kv;
    this.#load = load;
  }

  subscribedKeys = $derived(Object.keys(this.shows).sort((a, b) => this.shows[a]!.title.localeCompare(this.shows[b]!.title)));

  episodeIndex = $derived.by(() => {
    const map = new Map<string, Episode>();
    for (const list of Object.values(this.episodes)) for (const e of list) map.set(e.id, e);
    for (const e of this.queue) if (!map.has(e.id)) map.set(e.id, e);
    return map;
  });

  newEpisodes = $derived(newEpisodes(this.episodes, this.subscribedKeys, this.progress));
  continueListening = $derived(inProgress(this.progress, this.episodeIndex));

  async load(): Promise<void> {
    const [shows, progress, queue] = await Promise.all([
      this.#kv.get<Record<string, Show>>('shows'),
      this.#kv.get<Record<string, Progress>>('progress'),
      this.#kv.get<Episode[]>('queue'),
    ]);
    this.shows = shows ?? {};
    this.progress = progress ?? {};
    this.queue = queue ?? [];
    const lists: Record<string, Episode[]> = {};
    await Promise.all(Object.keys(this.shows).map(async (key) => { lists[key] = (await this.#kv.get<Episode[]>(`episodes:${key}`)) ?? []; }));
    this.episodes = lists;
    this.loaded = true;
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
    this.#browsed.set(parsed.show.key, parsed.show);
    if (this.isSubscribed(parsed.show.key)) await this.#store(parsed);
    else this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
    return parsed;
  }

  async subscribe(parsed: ParsedFeed): Promise<void> {
    this.shows = { ...this.shows, [parsed.show.key]: parsed.show };
    await this.#kv.set('shows', $state.snapshot(this.shows));
    await this.#store(parsed);
  }

  async unsubscribe(key: string): Promise<void> {
    const { [key]: removed, ...rest } = this.shows;
    if (removed) this.#browsed.set(key, removed);
    this.shows = rest;
    delete this.stale[key];
    await this.#kv.set('shows', $state.snapshot(this.shows));
    await this.#kv.del(`episodes:${key}`);
  }

  async #store(parsed: ParsedFeed): Promise<void> {
    this.episodes = { ...this.episodes, [parsed.show.key]: parsed.episodes };
    delete this.stale[parsed.show.key];
    if (this.isSubscribed(parsed.show.key)) {
      this.shows = { ...this.shows, [parsed.show.key]: parsed.show };
      await this.#kv.set('shows', $state.snapshot(this.shows));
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
        try { await this.#store(await this.#load(key)); } catch { failed.push(this.shows[key]?.title ?? key); this.stale[key] = true; }
      });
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
    this.#saveSoon();
  }

  markPlayed(episode: Episode, played: boolean): void {
    this.progress[episode.id] = setPlayed(this.progress[episode.id], played, Date.now());
    if (played) this.removeFromQueue(episode.id);
    this.#saveSoon(0);
  }

  #saveSoon(delay = 4000): void {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      void this.#kv.set('progress', $state.snapshot(this.progress));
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
