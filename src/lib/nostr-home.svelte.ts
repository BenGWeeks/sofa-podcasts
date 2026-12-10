/**
 * Home's rows from Nostr (read-only): "On Nostr now", the episodes people wrote about lately,
 * and, signed in, "From people you follow". Each is an episode Podcast Index can name (its show
 * by podcast:guid, then the episode by its guid): one it can't is left out, and so is a show
 * whose publisher said no to comments. Asked at most every few minutes, each time within one
 * deadline; comments switched off asks nothing and shows neither row.
 */
import type { GuidEpisode } from '../../shared/api.ts';
import { fetchActivity, fetchFollows, type Activity } from './nostr/activity.ts';
import { addAuthors, shortKey, type Author, type RelayReader } from './nostr/comments.ts';

export interface NostrEpisode {
  /** For the focus: the show's guid and the episode's. */
  key: string;
  feedUrl: string;
  showGuid: string;
  showTitle: string;
  image: string;
  itemGuid: string;
  title: string;
  /** Notes about it (of those asked for), and the newest one's time. */
  count: number;
  latest: number;
  /** Who wrote them, newest first (the friends row shows the first). */
  people: { pubkey: string; author: Author }[];
}

export interface NostrHomeDeps {
  reader: RelayReader;
  /** Relays to read notes from (the comments relays: configured, and Fountain's). */
  readRelays: () => string[];
  /** The configured relays alone, once the server's config has loaded ([] before): the only ones asked for your follow list. */
  accountRelays: () => string[];
  /** Signed in as (null: not). */
  pubkey: () => string | null;
  /** "Show comments from Nostr" is on. */
  commentsOn: () => boolean;
  /** Podcast Index can be asked (a key, and its switch on). */
  canResolve: () => boolean;
  /** Podcast Index's answer; `signal` stops the request (the refresh's deadline, or it being called off). */
  resolve: (showGuid: string, itemGuid: string, signal: AbortSignal) => Promise<GuidEpisode | null>;
  /** The show's publisher said no to comments (by its feed address). */
  publisherOff: (feedUrl: string) => boolean;
  now?: () => number;
}

/** Each refresh (both rows, names included) is stopped after this. */
export const NOSTR_HOME_DEADLINE_MS = 15_000;
/** Asked again only after this long. */
export const NOSTR_HOME_FRESH_MS = 5 * 60_000;
/** Episodes shown in a row, at most; and Podcast Index questions asked for one, at most. */
export const ROW_SIZE = 10;
const MAX_RESOLVED_TRIES = 16;
const RESOLVING_AT_ONCE = 4;

export class NostrHome {
  everyone = $state.raw<NostrEpisode[]>([]);
  friends = $state.raw<NostrEpisode[]>([]);
  /** Whose follows `friends` are (a sign-out or another account empties it at once). */
  friendsOf = $state<string | null>(null);
  loading = $state(false);
  #deps: NostrHomeDeps;
  #at = 0;
  #atFor: string | null = null;
  #running: AbortController | null = null;
  /** Who the running refresh is for (null: signed out). */
  #runningFor: string | null = null;

  constructor(deps: NostrHomeDeps) {
    this.#deps = deps;
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }

  /**
   * Shown now, checked as it is shown: nothing while comments are off or Podcast Index can't be
   * asked, never a show whose publisher has said no since, and the friends row only for who is
   * signed in.
   */
  get shownEveryone(): NostrEpisode[] { return this.#shown(this.everyone); }
  get shownFriends(): NostrEpisode[] {
    const me = this.#deps.pubkey();
    return me && this.friendsOf === me ? this.#shown(this.friends) : [];
  }

  #shown(row: NostrEpisode[]): NostrEpisode[] {
    if (!this.#deps.commentsOn() || !this.#deps.canResolve()) return [];
    return row.filter((e) => !this.#deps.publisherOff(e.feedUrl));
  }

  /**
   * Ask again if it has been a while, or the account changed; `force`: ask now. Whatever is
   * running is called off first if it is no longer wanted (comments off, no Podcast Index, or
   * for another account): nothing is asked for after that.
   */
  async refresh(force = false): Promise<void> {
    const me = this.#deps.pubkey();
    // Another account's row goes, and with it the last refresh's freshness (whoever it was for):
    // back to that account, or signed out, asks again.
    if (me !== this.friendsOf) { if (this.friendsOf !== null) { this.#atFor = null; this.#at = 0; } this.friends = []; this.friendsOf = null; }
    if (!this.#deps.commentsOn() || !this.#deps.canResolve()) { this.stop(); return; }
    if (this.#running && this.#runningFor !== me) this.stop();
    if (!force && this.#running) return;
    if (!force && me === this.#atFor && this.#now() - this.#at < NOSTR_HOME_FRESH_MS) return;
    this.#running?.abort();
    const controller = new AbortController();
    this.#running = controller;
    this.#runningFor = me;
    const timer = setTimeout(() => controller.abort(new Error('Took too long')), NOSTR_HOME_DEADLINE_MS);
    this.loading = true;
    const { signal } = controller;
    try {
      const relays = this.#deps.readRelays();
      const seconds = Math.floor(this.#now() / 1000);
      const everyone = this.#row(fetchActivity({ relays, reader: this.#deps.reader, now: seconds, signal }), signal);
      const friends = me ? this.#friendsRow(me, seconds, signal) : Promise.resolve(null);
      const [all, mine] = await Promise.allSettled([everyone, friends]);
      if (signal.aborted && this.#running !== controller) return;
      if (all.status === 'fulfilled') this.everyone = all.value;
      if (mine.status === 'fulfilled' && mine.value && me === this.#deps.pubkey()) { this.friends = mine.value; this.friendsOf = me; }
      // Asked again sooner if neither row came.
      if (all.status === 'fulfilled' || mine.status === 'fulfilled') { this.#at = this.#now(); this.#atFor = me; }
    } finally {
      clearTimeout(timer);
      if (this.#running === controller) { this.#running = null; this.loading = false; }
    }
  }

  /** Stop whatever is being asked (Home gone, comments off, signed out). */
  stop(): void {
    this.#running?.abort(new Error('Called off'));
    this.#running = null;
    this.#runningFor = null;
    this.loading = false;
  }

  /**
   * Everything about who you follow (the list, their notes, their profiles) is asked only of the
   * configured relays: never Fountain's, which is read for episode comments and "On Nostr now" alone.
   */
  async #friendsRow(me: string, now: number, signal: AbortSignal): Promise<NostrEpisode[]> {
    const relays = this.#deps.accountRelays();
    if (!relays.length) return [];
    const follows = await fetchFollows(me, { relays, reader: this.#deps.reader, now, signal });
    signal.throwIfAborted();
    if (!follows.length) return [];
    const row = await this.#row(fetchActivity({ relays, reader: this.#deps.reader, now, signal, authors: follows }), signal);
    signal.throwIfAborted();
    // Who: names and pictures of the people shown (their own profiles), as for comments.
    const people = row.flatMap((e) => e.people.slice(0, 1));
    await addAuthors(people, { relays, reader: this.#deps.reader, profiles: new Map(), maxWaitMs: 4000, now, signal }).catch(() => undefined);
    return row;
  }

  /** The activity, as episodes Podcast Index can name, newest first, at most ROW_SIZE. */
  async #row(activity: Promise<Activity[]>, signal: AbortSignal): Promise<NostrEpisode[]> {
    const list = (await activity).slice(0, MAX_RESOLVED_TRIES);
    const found: (NostrEpisode | null)[] = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < list.length && !signal.aborted) {
        const i = next++;
        const a = list[i]!;
        try {
          const hit = await this.#deps.resolve(a.showGuid, a.itemGuid, signal);
          if (signal.aborted) return;
          if (!hit || this.#deps.publisherOff(hit.show.feedUrl)) continue;
          found[i] = {
            key: `${a.showGuid}:${a.itemGuid}`, feedUrl: hit.show.feedUrl, showGuid: a.showGuid, showTitle: hit.show.title, image: hit.show.image,
            itemGuid: a.itemGuid, title: hit.episode.title, count: a.count, latest: a.latest,
            people: a.people.map((pubkey) => ({ pubkey, author: { name: shortKey(pubkey), picture: '' } })),
          };
        } catch { /* not named this time: left out */ }
      }
    };
    await Promise.all(Array.from({ length: RESOLVING_AT_ONCE }, worker));
    return found.filter((e): e is NostrEpisode => !!e).slice(0, ROW_SIZE);
  }
}
