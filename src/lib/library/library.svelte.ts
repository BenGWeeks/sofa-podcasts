/**
 * The listener's library: subscriptions, their episodes, listening progress and the up-next
 * queue. Kept in this app's browser profile (IndexedDB), so it survives restarts.
 */
import { api, ApiError } from '../api.ts';
import { digest } from '../digest.ts';
import { FeedTooBig, parseFeed, type ParsedFeed } from '../feed/parse.ts';
import { itemKey } from '../nostr-local.ts';
import type { OpmlFeed } from '../feed/opml.ts';
import type { KV } from '../kv.ts';
import type { Episode, Progress, Show } from '../types.ts';
import { dequeue, enqueue, inProgress, isPartHeard, KEEP_STARTED, moveInQueue, newEpisodes, recordProgress, setPlayed, staleProgress } from './core.ts';

/** Shows looked at but not subscribed to: the last few keep their episodes in memory. */
export const KEEP_BROWSED = 5;
const PROGRESS = 'progress:';
const STARTED = 'started:';
/**
 * A feed read under this build: ids from before it have been put right, once (#follow). Saved by
 * the digest of the feed's address, never the address: a feed only looked at is not otherwise
 * saved, and a private one's address holds its subscriber's token.
 */
const IDS_CHECKED = 'ids-v2:';
/** After a failed save. */
const SAVE_RETRY_MS = 30_000;

/** An episode under Continue listening, with what its card needs, whatever happens to its show or its feed. */
interface Started {
  episode: Episode;
  show?: Show;
}

export type FeedLoader = (feedUrl: string) => Promise<ParsedFeed>;

/**
 * A feed through the server. Which feed gets tips is never decided here: only in Boost (see TipFeeds).
 * One past the server's own size limit (413) is too big to read even in part: FeedTooBig.
 */
export const loadFeedViaServer: FeedLoader = async (feedUrl) => {
  let xml: string;
  try { xml = await api.fetchText(feedUrl); } catch (e) {
    if (e instanceof ApiError && e.status === 413) throw new FeedTooBig('That feed is too big');
    throw e;
  }
  return parseFeed(xml, feedUrl);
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
  #unsaved = { progress: new Set<string>(), started: new Set<string>(), queue: false, checked: new Set<string>() };
  /** Feeds whose ids have been put right (or needed nothing): by the digest of the feed's address, as saved under IDS_CHECKED. */
  #idsChecked = new Set<string>();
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
    const [shows, progress, old, queue, started, checked] = await Promise.all([
      this.#kv.get<Record<string, Show>>('shows'),
      this.#kv.list<Progress>(PROGRESS),
      this.#kv.get<Record<string, Progress>>('progress'),
      this.#kv.get<Episode[]>('queue'),
      this.#kv.list<Started>(STARTED),
      this.#kv.list<true>(IDS_CHECKED),
    ]);
    for (const hash of Object.keys(checked)) this.#idsChecked.add(hash);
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
   * bulletin has the same audio address every day). One no longer in the list whose item now
   * says no to comments (deniedItems: its audio taken away, say) says so too, saved with it.
   */
  #follow(parsed: ParsedFeed): void {
    const showKey = parsed.show.key;
    const latest = new Map(parsed.episodes.map((e) => [e.id, e]));
    // Ids made by earlier versions are put right on the first read of a feed under this one, and
    // never again: a later read could take another episode, now at the same address, for it.
    const feed = digest(showKey);
    if (this.loaded && !this.#idsChecked.has(feed)) {
      for (const [old, episode] of this.#corrections(showKey, parsed.episodes)) this.#moveId(old, episode);
      this.#idsChecked.add(feed);
      this.#unsaved.checked.add(feed);
    }
    for (const e of this.episodes[showKey] ?? []) this.#keepStarted(e);
    const denied = new Set((parsed.deniedItems ?? []).map(itemKey));
    const changed = (old: Episode): Episode | undefined => {
      const now = latest.get(old.id);
      if (now) return JSON.stringify(now) !== JSON.stringify(old) ? ($state.snapshot(now) as Episode) : undefined;
      if (old.showKey !== showKey || old.commentsOff || !denied.has(itemKey(old.guid))) return undefined;
      const { nostrThread: _thread, ...kept } = $state.snapshot(old) as Episode;
      return { ...kept, commentsOff: true };
    };
    for (const [id, kept] of Object.entries(this.#started)) {
      const episode = changed(kept.episode);
      if (!episode) continue;
      this.#started = { ...this.#started, [id]: { ...kept, episode } };
      this.#unsaved.started.add(id);
    }
    if (this.queue.some(changed)) this.#setQueue(this.queue.map((e) => changed(e) ?? e));
  }

  #idListeners = new Set<(oldId: string, episode: Episode) => void>();
  /** Episodes held outside the library (what the player has), so a read can correct their ids too. */
  #held = new Set<() => Episode | null>();

  /** An episode held outside the library (the player's): its id is corrected as a saved one is. Returns the call that stops it. */
  hold(episode: () => Episode | null): () => void {
    this.#held.add(episode);
    return () => { this.#held.delete(episode); };
  }

  /**
   * Told when a read corrects an id (#corrections, #moveId), with the episode as now read: the player, so the
   * episode it holds is the new one, and what it saves from then on is saved under the new id.
   * Returns the call that stops it.
   */
  whenIdCorrected(listener: (oldId: string, episode: Episode) => void): () => void {
    this.#idListeners.add(listener);
    return () => { this.#idListeners.delete(listener); };
  }

  /**
   * An id corrected: an episode saved under its audio address (the id when no guid of it was read,
   * as an earlier version read some broken feeds) whose read now finds its own guid. A one-off for
   * those, kept narrow, done on a feed's first read under this build only (#follow), with the
   * copies held from before it (nothing remembers a correction afterwards): a saved
   * id no episode in this read has moves only to the one episode whose audio address it is,
   * exactly (never when several are on it, as a bulletin's latest.mp3), and only if it is
   * certainly the same episode: every copy of it held (the feed's list as last read, Continue
   * listening, Up next, the player's) has the new episode's title (trimmed, any case) and date (to
   * the second). Without a date on both, or without any copy (a place or a played mark alone), it
   * never moves. What is saved under the old id moves to the new one, merged with anything already
   * there (the later progress; Up next once), so the same recording is never two episodes.
   * Which ids would move, old to new (none once the feed is checked): #keepNos asks before the
   * read is told of, #follow moves them.
   */
  #corrections(showKey: string, next: Episode[]): Map<string, Episode> {
    const moves = new Map<string, Episode>();
    if (!this.loaded || this.#idsChecked.has(digest(showKey))) return moves;
    const prefix = `${showKey}\u0001`;
    const latest = new Set(next.map((e) => e.id));
    const held = this.#heldNow();
    const copies = [...(this.episodes[showKey] ?? []), ...Object.values(this.#started).map((s) => s.episode), ...this.queue, ...held];
    const stale = new Set([...Object.keys(this.progress), ...Object.keys(this.#started), ...this.queue.map((q) => q.id), ...held.map((e) => e.id)].filter((id) => id.startsWith(prefix) && !latest.has(id)));
    if (!stale.size) return moves;
    const byAudio = new Map<string, Episode[]>();
    for (const e of next) byAudio.set(e.enclosure.url, [...(byAudio.get(e.enclosure.url) ?? []), e]);
    const title = (e: Episode) => e.title.trim().toLowerCase();
    const second = (e: Episode) => Math.floor(e.pubDate / 1000);
    const same = (a: Episode, b: Episode) => title(a) === title(b) && !!a.pubDate && !!b.pubDate && second(a) === second(b);
    for (const old of stale) {
      const found = byAudio.get(old.slice(prefix.length)) ?? [];
      if (found.length !== 1) continue;
      const mine = copies.filter((c) => c.id === old);
      if (!mine.length || !mine.every((c) => same(c, found[0]!))) continue; // not certainly that episode
      moves.set(old, found[0]!);
    }
    return moves;
  }

  /** What the player (and anyone else holding one) has now. */
  #heldNow(): Episode[] {
    return [...this.#held].map((h) => { try { return h(); } catch { return null; } }).filter((e): e is Episode => !!e);
  }

  #moveId(old: string, e: Episode): void {
    const heard = this.progress[old];
    if (heard) {
      const now = this.progress[e.id];
      if (!now || heard.updatedAt > now.updatedAt) this.progress[e.id] = heard;
      delete this.progress[old];
      this.#unsaved.progress.add(old).add(e.id);
    }
    const kept = this.#started[old];
    if (kept) {
      this.#dropStarted(old);
      if (!(e.id in this.#started)) {
        this.#started = { ...this.#started, [e.id]: { ...kept, episode: $state.snapshot(e) as Episode } };
        this.#unsaved.started.add(e.id);
      }
    }
    if (this.isQueued(old)) {
      const fresh = $state.snapshot(e) as Episode;
      const queued = this.isQueued(e.id);
      this.#setQueue(this.queue.flatMap((q) => (q.id !== old ? [q] : queued ? [] : [fresh])));
    }
    for (const listener of this.#idListeners) { try { listener(old, e); } catch { /* one listener's trouble isn't the read's */ } }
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

  /** Told of every read of a feed from the network as it completes (not of a saved one handed back). */
  onRead?: (parsed: ParsedFeed) => void;
  #readListeners = new Set<(parsed: ParsedFeed) => void>();

  /**
   * Also told of every read of a feed from the network as it completes, after onRead, whoever
   * asked for it (a show page, a card opened from Home, a refresh) and whatever they do next.
   * Returns the call that stops it.
   */
  whenRead(listener: (parsed: ParsedFeed) => void): () => void {
    this.#readListeners.add(listener);
    return () => { this.#readListeners.delete(listener); };
  }

  /** Told of a feed too big to read even in part (FeedTooBig): its comments can't be checked. */
  onTooBig?: (feedUrl: string) => void;

  /**
   * A read too big to read whole (oversized) can add a no, never lift one: an episode a copy the
   * library holds says no for (its list, Up next, Continue listening) still says no, and is among
   * the read's denied items. Only a read of the whole feed can lift it. A copy whose id this read
   * corrects (#corrections) says it for the episode it becomes too, before anyone is told of the
   * read: the copy moved to the new id is that episode, no included.
   */
  #keepNos(parsed: ParsedFeed): ParsedFeed {
    if (!parsed.oversized) return parsed;
    const key = parsed.show.key;
    const said = new Map<string, string>();
    const moves = this.#corrections(key, parsed.episodes);
    for (const e of [...(this.episodes[key] ?? []), ...this.queue, ...Object.values(this.#started).map((s) => s.episode), ...this.#heldNow()]) {
      if (e.showKey !== key || !e.commentsOff) continue;
      said.set(itemKey(e.guid), e.guid);
      const to = moves.get(e.id);
      if (to) said.set(itemKey(to.guid), to.guid);
    }
    if (!said.size) return parsed;
    for (const e of parsed.episodes) if (said.has(itemKey(e.guid)) && !e.commentsOff) { e.commentsOff = true; delete e.nostrThread; }
    const denied = new Map((parsed.deniedItems ?? []).map((g) => [itemKey(g), g]));
    for (const [k, guid] of said) if (!denied.has(k)) denied.set(k, guid);
    parsed.deniedItems = [...denied.values()];
    return parsed;
  }

  #told(parsed: ParsedFeed): ParsedFeed {
    this.onRead?.(parsed);
    for (const listener of this.#readListeners) { try { listener(parsed); } catch { /* one listener's trouble isn't the read's */ } }
    return parsed;
  }

  #fetch(feedUrl: string): Promise<ParsedFeed> {
    let fetching = this.#fetching.get(feedUrl);
    if (!fetching) {
      fetching = this.#load(feedUrl)
        .then((parsed) => this.#told(this.#keepNos(parsed)), (e: unknown) => { if (e instanceof FeedTooBig) this.onTooBig?.(feedUrl); throw e; })
        .finally(() => this.#fetching.delete(feedUrl));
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
      this.#follow(parsed);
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
    this.#follow(parsed);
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
    if (!going.progress.size && !going.started.size && !going.queue && !going.checked.size && !Object.keys(more).length) return;
    this.#unsaved = { progress: new Set(), started: new Set(), queue: false, checked: new Set() };
    const save = $state.snapshot(more) as Record<string, unknown>, remove: string[] = [];
    const put = (key: string, value: unknown) => { if (value) save[key] = $state.snapshot(value); else remove.push(key); };
    for (const id of going.progress) put(PROGRESS + id, this.progress[id]);
    for (const id of going.started) put(STARTED + id, this.#started[id]);
    if (going.queue) save.queue = $state.snapshot(this.queue);
    for (const feed of going.checked) save[IDS_CHECKED + feed] = true;
    try { await this.#kv.change(save, remove); } catch (e) {
      for (const id of going.progress) this.#unsaved.progress.add(id);
      for (const id of going.started) this.#unsaved.started.add(id);
      this.#unsaved.queue ||= going.queue;
      for (const feed of going.checked) this.#unsaved.checked.add(feed);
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
