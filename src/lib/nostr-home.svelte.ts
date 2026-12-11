/**
 * Home's rows from Nostr (read-only): "On Nostr now", the episodes people wrote about lately,
 * and, signed in, "From people you follow". No key is needed. Each episode is named, if it can
 * be, from the library first (its show by podcast:guid, then the episode by its guid: nothing
 * asked), then by Podcast Index when it can be asked. One that can't be named is still shown, as
 * its newest note: who wrote it, what they wrote (plain text) and when. A show whose publisher
 * said no to comments is left out, as soon as the TV knows. Asked at most every few minutes,
 * each time within one deadline; comments switched off asks nothing and shows neither row.
 */
import type { GuidEpisode } from '../../shared/api.ts';
import { fetchActivity, fetchFollows, type Activity } from './nostr/activity.ts';
import { addAuthors, shortKey, type Author, type RelayReader } from './nostr/comments.ts';
import type { LocalFinder, LocalHit } from './nostr-local.ts';

export interface NostrPerson { pubkey: string; author: Author }

export interface NostrEpisode {
  /** For the focus: the show's guid and the episode's. */
  key: string;
  /**
   * Who named it: a show in the library ('local'), Podcast Index ('index'), or nobody ('note':
   * the card is its newest note; `feedUrl` is set if the library has the show but not the episode).
   */
  from: 'local' | 'index' | 'note';
  /** The show's feed, as the library keys it (or as Podcast Index lists it); '' when the show isn't known. */
  feedUrl: string;
  showGuid: string;
  showTitle: string;
  image: string;
  itemGuid: string;
  /** The episode's title ('' for a note: a title is never made up from the note). */
  title: string;
  /** Notes about it (of those asked for), and the newest one's time. */
  count: number;
  latest: number;
  /** Who wrote them, newest first (the friends row shows the first). */
  people: NostrPerson[];
  /** Its newest note that says something, by `who` (one of `people`). */
  note?: { who: NostrPerson; text: string; at: number };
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
  /**
   * What the rows are made from is known: the server's config (its relays, and whether Podcast
   * Index can be asked) and the library. Nothing is asked before, so a refresh made too early
   * can't stand for the next few minutes.
   */
  ready: () => boolean;
  /** The library's shows and episodes, to name notes with before anyone is asked (once per refresh). */
  local: () => LocalFinder;
  /** Podcast Index can be asked (a key, and its switch on): only then is it asked, for what the library can't name. */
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
/** Episodes shown in a row, at most. Podcast Index is asked about at most MAX_RESOLVED_TRIES for one. */
export const ROW_SIZE = 10;
const MAX_RESOLVED_TRIES = 16;
/** Show guids whose feeds are remembered (for publishers' no), at most. */
const MAX_KNOWN_SHOWS = 500;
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
  /** The feeds a show guid was named as (library or Podcast Index), so a publisher's no also covers its notes no one could name. */
  #feedsOf = new Map<string, string[]>();

  constructor(deps: NostrHomeDeps) {
    this.#deps = deps;
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }

  /**
   * Shown now, checked as it is shown: nothing while comments are off, never a show whose
   * publisher has said no since, and the friends row only for who is signed in.
   */
  get shownEveryone(): NostrEpisode[] { return this.#shown(this.everyone); }
  get shownFriends(): NostrEpisode[] {
    const me = this.#deps.pubkey();
    return me && this.friendsOf === me ? this.#shown(this.friends) : [];
  }

  #shown(row: NostrEpisode[]): NostrEpisode[] {
    if (!this.#deps.commentsOn()) return [];
    return row.filter((e) => !this.#saidNo(e));
  }

  /** Its show's publisher said no: its own feed, or any feed its show guid was named as. */
  #saidNo(e: NostrEpisode): boolean {
    const off = this.#deps.publisherOff;
    return (!!e.feedUrl && off(e.feedUrl)) || (this.#feedsOf.get(e.showGuid) ?? []).some(off);
  }

  #knowFeed(showGuid: string, feedUrl: string): void {
    const feeds = this.#feedsOf.get(showGuid) ?? [];
    this.#feedsOf.delete(showGuid);
    this.#feedsOf.set(showGuid, feeds.includes(feedUrl) ? feeds : [...feeds, feedUrl].slice(-4));
    for (const old of this.#feedsOf.keys()) { if (this.#feedsOf.size <= MAX_KNOWN_SHOWS) break; this.#feedsOf.delete(old); }
  }

  /**
   * Ask again if it has been a while, or the account changed; `force`: ask now. Whatever is
   * running is called off first if it is no longer wanted (comments off, or for another
   * account): nothing is asked for after that.
   */
  async refresh(force = false): Promise<void> {
    const me = this.#deps.pubkey();
    // Another account's row goes, and with it the last refresh's freshness (whoever it was for):
    // back to that account, or signed out, asks again.
    if (me !== this.friendsOf) { if (this.friendsOf !== null) { this.#atFor = null; this.#at = 0; } this.friends = []; this.friendsOf = null; }
    if (!this.#deps.commentsOn()) { this.stop(); return; }
    if (!this.#deps.ready()) return;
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
      const everyone = this.#everyoneRow(relays, seconds, signal);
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
    await this.#names(row.flatMap((e) => [e.people[0], e.note?.who]), relays, now, signal);
    return row;
  }

  /** On Nostr now: the names asked for are only those of the notes shown as notes (a named episode shows a count). */
  async #everyoneRow(relays: string[], now: number, signal: AbortSignal): Promise<NostrEpisode[]> {
    const row = await this.#row(fetchActivity({ relays, reader: this.#deps.reader, now, signal }), signal);
    signal.throwIfAborted();
    await this.#names(row.map((e) => (e.from === 'note' ? e.note?.who : undefined)), relays, now, signal);
    return row;
  }

  async #names(people: (NostrPerson | undefined)[], relays: string[], now: number, signal: AbortSignal): Promise<void> {
    const wanted = [...new Set(people.filter((p): p is NostrPerson => !!p))];
    if (!wanted.length) return;
    await addAuthors(wanted, { relays, reader: this.#deps.reader, profiles: new Map(), maxWaitMs: 4000, now, signal }).catch(() => undefined);
  }

  /**
   * The activity, newest first, at most ROW_SIZE: each named by the library, else by Podcast
   * Index (asked only if it can be), else shown as its newest note (one with no words: left out).
   * A show whose publisher said no (its feed, or what the TV last read of it), or an episode
   * whose feed said no, is left out, named or not: a note no one could name included, if its
   * show guid was ever named as that feed.
   */
  async #row(activity: Promise<Activity[]>, signal: AbortSignal): Promise<NostrEpisode[]> {
    const list = (await activity).slice(0, MAX_RESOLVED_TRIES);
    let find: LocalFinder | null = null;
    try { find = this.#deps.local(); } catch { /* the library can't be read: named by others, or shown as notes */ }
    const canResolve = this.#deps.canResolve();
    const found: (NostrEpisode | null)[] = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < list.length && !signal.aborted) {
        const i = next++;
        const a = list[i]!;
        const people = a.people.map((pubkey) => ({ pubkey, author: { name: shortKey(pubkey), picture: '' } }));
        const who = a.note && people.find((p) => p.pubkey === a.note!.pubkey);
        const base = {
          key: `${a.showGuid}:${a.itemGuid}`, showGuid: a.showGuid, itemGuid: a.itemGuid, count: a.count, latest: a.latest, people,
          ...(a.note && who ? { note: { who, text: a.note.text, at: a.note.at } } : {}),
        };
        let held: LocalHit | null = null;
        try { held = find?.(a.showGuid, a.itemGuid) ?? null; } catch { /* not named here */ }
        if (held) this.#knowFeed(a.showGuid, held.show.key);
        if (held && (held.episode?.commentsOff || this.#deps.publisherOff(held.show.key))) continue;
        if (held?.episode) {
          found[i] = { ...base, from: 'local', feedUrl: held.show.key, showTitle: held.show.title, image: held.episode.image || held.show.image, title: held.episode.title };
          continue;
        }
        if (canResolve) {
          try {
            const hit = await this.#deps.resolve(a.showGuid, a.itemGuid, signal);
            if (signal.aborted) return;
            if (hit) this.#knowFeed(a.showGuid, hit.show.feedUrl);
            if (hit && this.#deps.publisherOff(hit.show.feedUrl)) continue;
            if (hit) {
              found[i] = { ...base, from: 'index', feedUrl: hit.show.feedUrl, showTitle: hit.show.title, image: hit.show.image, title: hit.episode.title };
              continue;
            }
          } catch { if (signal.aborted) return; /* not named this time: shown as its note */ }
        }
        if (!base.note) continue;
        found[i] = { ...base, from: 'note', feedUrl: held?.show.key ?? '', showTitle: held?.show.title ?? '', image: held?.show.image ?? '', title: '' };
      }
    };
    await Promise.all(Array.from({ length: RESOLVING_AT_ONCE }, worker));
    // A note on a show another note's lookup found the publisher's no for: left out too.
    return found.filter((e): e is NostrEpisode => !!e && !this.#saidNo(e)).slice(0, ROW_SIZE);
  }
}
