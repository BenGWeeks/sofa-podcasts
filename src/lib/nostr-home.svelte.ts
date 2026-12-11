/**
 * Home's rows from Nostr (read-only): "On Nostr now", the episodes people wrote about lately,
 * and, signed in, "From people you follow". No key is needed. Each episode is named, if it can
 * be, from the library first (its show by podcast:guid, then the episode by its guid: nothing
 * asked), then by Podcast Index when it can be asked. One that can't be named is still shown, as
 * its newest note: who wrote it, what they wrote (plain text) and when; in On Nostr now only if
 * its show is matched to a feed, so its publisher's no could be checked (SHOW_UNMAPPED_NOTES).
 * A show whose publisher said no to comments is left out of both rows, as soon as the TV knows. Asked at most every few minutes,
 * each time within one deadline; comments switched off asks nothing and shows neither row.
 */
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { UNTITLED_EPISODE, type GuidEpisode } from '../../shared/api.ts';
import { fetchActivity, fetchFollows, MAX_ACTIVITY, type Activity } from './nostr/activity.ts';
import { addAuthors, shortKey, type Author, type RelayReader } from './nostr/comments.ts';
import { episodeKey, isShowGuid, itemKey, type LocalFinder, type LocalHit } from './nostr-local.ts';
import type { Episode, Show } from './types.ts';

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
  /** Named by the library: the episode and show as the library holds them (OK opens these, as saved). */
  saved?: { episode: Episode; show: Show };
  /** A note whose show Podcast Index named (a public directory), though not with a title. */
  listed?: true;
}

export type NostrRow = 'everyone' | 'friends';

/**
 * THE SWITCH POINT, per row, for a note no one could name whose show the TV has never matched
 * to a feed (by the library or Podcast Index): its publisher's no to comments can't be checked.
 * true: shown. false: left out until its show guid is matched to a feed.
 * From people you follow: shown (people you chose). On Nostr now (strangers): only what could
 * be checked. A publisher's known no hides a note in either row. Read through
 * NostrHomeDeps.unmappedNotes (tests set it), nowhere else; applied as a row is made and as it is shown.
 */
export const SHOW_UNMAPPED_NOTES: Readonly<Record<NostrRow, boolean>> = { friends: true, everyone: false };

/**
 * An episode's real title, or '': one the feed (or Podcast Index) didn't give is no title, so
 * the card is the note. Told by the flag our parser or resolver sets (untitledFlag), never by the
 * words alone: an episode its publisher really called "Untitled episode" is parsed now with
 * `untitled: false` and keeps that title. A record with no flag at all and exactly our
 * placeholder was saved before the flag existed: that title was ours, so it is none.
 */
export function realTitle(episode: { title: string; untitled?: boolean } | undefined): string {
  if (!episode || episode.untitled) return '';
  if (episode.untitled === undefined && episode.title === UNTITLED_EPISODE) return '';
  return episode.title.trim();
}

/** A show a guid was matched to (by the library or Podcast Index): its feed, and how to show it. */
interface KnownShow { feedUrl: string; title: string; image: string; listed: boolean }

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
  /** The feed, as the library holds it now, says no to comments on this episode (by guid: sameItemGuid). */
  episodeOff?: (feedUrl: string, itemGuid: string) => boolean;
  /**
   * The feed's latest read was too big to read whole (comments.feedUnchecked): for the whole show
   * (no `itemGuid`), or for an episode not among those read. Unchecked, not a no. On Nostr now
   * leaves such a card out as the rows are made (as it does a show no feed is known for); From
   * people you follow shows it; a card already shown, or open, stays.
   */
  feedUnchecked?: (feedUrl: string, itemGuid?: string) => boolean;
  /** SHOW_UNMAPPED_NOTES unless given (tests). */
  unmappedNotes?: Readonly<Record<NostrRow, boolean>>;
  now?: () => number;
}

/** Each refresh (both rows, names included) is stopped after this. */
export const NOSTR_HOME_DEADLINE_MS = 15_000;
/** Asked again only after this long. */
export const NOSTR_HOME_FRESH_MS = 5 * 60_000;
/** Episodes shown in a row, at most. */
export const ROW_SIZE = 10;
/**
 * Podcast Index questions for one row, at most: every episode read (fetchActivity keeps at most
 * MAX_ACTIVITY, a couple more than a row, for those left out).
 */
const MAX_RESOLVED_TRIES = MAX_ACTIVITY;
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
  /**
   * The shows a show guid was named as (library or Podcast Index), so a publisher's no also covers
   * its notes no one could name. Reactive: a dialog open on one of those notes sees a new match at once.
   */
  #feedsOf = new SvelteMap<string, KnownShow[]>();
  /**
   * Sticky: show guids, and episodes (episodeKey), that any feed the TV matched them to said no
   * for, as read when it was matched (library or Podcast Index). Kept apart from #feedsOf, which
   * keeps only a few feeds per show, so no denial is ever forgotten for want of room. Only grows,
   * for as long as the app runs. Reactive, like #feedsOf, for open notes.
   */
  #deniedShows = new SvelteSet<string>();
  #deniedEpisodes = new SvelteSet<string>();
  /**
   * Sticky too, by feed address: feeds read that said no (the whole show), and `feed + itemKey` for
   * an episode's no. For feeds with no podcast:guid of their own: a card is checked through every
   * feed its show guid is matched to, and each guid matched to such a feed (now or later) takes
   * its no's into the sets above.
   */
  #deniedFeeds = new SvelteSet<string>();
  #deniedFeedItems = new SvelteSet<string>();
  /**
   * Every show guid each feed address has been known by this session (its own podcast:guid on any
   * read, or a match by the library or Podcast Index): a later read without the guid still counts
   * for it. Kept apart from #feedsOf (which keeps only a few feeds per guid).
   */
  #guidsOfFeed = new Map<string, Set<string>>();
  /** The same links, the other way: each show guid's feed addresses. */
  #feedsByGuid = new Map<string, Set<string>>();
  /** Cards open in a dialog now (holdOpen): re-checked against the library at every refresh. */
  #open = new Set<NostrEpisode>();

  constructor(deps: NostrHomeDeps) {
    this.#deps = deps;
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }

  /**
   * Shown now, checked as it is shown: nothing while comments are off, never a show whose
   * publisher has said no since, and the friends row only for who is signed in.
   */
  get shownEveryone(): NostrEpisode[] { return this.#shown(this.everyone, 'everyone'); }
  get shownFriends(): NostrEpisode[] {
    const me = this.#deps.pubkey();
    return me && this.friendsOf === me ? this.#shown(this.friends, 'friends') : [];
  }

  #shown(row: NostrEpisode[], which: NostrRow): NostrEpisode[] {
    if (!this.#deps.commentsOn()) return [];
    return row.filter((e) => !this.#withheld(e, which));
  }

  /**
   * May this card still be shown, or its note stay open? Comments on, no publisher's no for its
   * show, and, for one from the friends row (`account`: who it was opened for), still that
   * account's row (else On Nostr now's). A dialog opened from a card asks this while it is open.
   */
  stillShown(e: NostrEpisode, account?: string | null): boolean {
    if (!this.#deps.commentsOn() || this.#withheld(e, account === undefined ? 'everyone' : 'friends')) return false;
    if (account === undefined) return true;
    return !!account && this.#deps.pubkey() === account && this.friendsOf === account;
  }

  /**
   * A card open in a dialog: every refresh re-checks its show (and episode) against the library,
   * even when no relay sends its note again. Returns the call that stops it (the dialog closing).
   */
  holdOpen(e: NostrEpisode): () => void {
    this.#open.add(e);
    return () => { this.#open.delete(e); };
  }

  /**
   * Left out of this row: a denial known for its show or episode (sticky), its publisher saying no
   * now, or (SHOW_UNMAPPED_NOTES off for the row) a note whose show no feed is known for.
   */
  #withheld(e: NostrEpisode, which: NostrRow): boolean {
    return !!this.denies(e.feedUrl, e.showGuid, e.itemGuid, this.#feedsFor(e))
      || this.#saidNo(e) || this.#episodeSaysNo(e) || (!this.#unmappedShown(which) && this.#unmapped(e));
  }

  /**
   * A no kept for good (any feed read's, or found opening a card) for this episode: 'show' (the
   * whole show's), 'episode', or null. By the feed's address (and `moreFeeds`), every guid that
   * address has been known by, and the show guid given, with every feed each of those guids was
   * matched to. The comments store's one gate asks this (comments.deniedElsewhere). Reactive.
   */
  denies(feedUrl: string, showGuid: string | undefined, itemGuid: string, moreFeeds: readonly string[] = []): 'show' | 'episode' | null {
    const guids = new Set(this.#guidsOfFeed.get(feedUrl) ?? []);
    if (isShowGuid(showGuid)) guids.add(showGuid.toLowerCase());
    const feeds = new Set(moreFeeds);
    if (feedUrl) feeds.add(feedUrl);
    for (const guid of guids) for (const feed of this.#feedsByGuid.get(guid) ?? []) feeds.add(feed);
    if ([...guids].some((g) => this.#deniedShows.has(g)) || [...feeds].some((f) => this.#deniedFeeds.has(f))) return 'show';
    const item = itemKey(itemGuid);
    if ([...guids].some((g) => this.#deniedEpisodes.has(episodeKey(g, itemGuid))) || [...feeds].some((f) => this.#deniedFeedItems.has(`${f}\u0001${item}`))) return 'episode';
    return null;
  }

  /**
   * A no found elsewhere (opening a card read its feed): with `itemGuid`, to that episode; without,
   * to the whole show. Kept for good, like any other, so a later read of the feed that no longer
   * has the episode can't bring its notes back.
   */
  deny(showGuid: string, itemGuid?: string): void {
    if (!isShowGuid(showGuid)) return; // only a guid notes could name a show by
    if (itemGuid === undefined) this.#deniedShows.add(showGuid.toLowerCase());
    else this.#deniedEpisodes.add(episodeKey(showGuid, itemGuid));
  }

  /**
   * A feed was read (any way: library.whenRead): the show its notes name it by (`showGuid`), and
   * every no it says, the whole show's and each episode's, kept for good, whether or not a card
   * for it is open or on screen, and whether or not the episode a card is about is in it.
   */
  learnFeed(feedUrl: string, showGuid: string | undefined, showOff: boolean, deniedItems: readonly string[]): void {
    // By the feed's address, always (a feed with no podcast:guid of its own included).
    if (showOff) this.#deniedFeeds.add(feedUrl);
    for (const item of deniedItems) this.#deniedFeedItems.add(`${feedUrl}\u0001${itemKey(item)}`);
    // By the guid notes name it by, if it has one shaped as notes have them: remembered.
    if (isShowGuid(showGuid)) this.#rememberGuid(feedUrl, showGuid);
    // Every guid this address has been known by (this read's, an earlier read's, a match) takes
    // every no it has given so far, this read's and earlier ones'.
    for (const guid of this.#guidsOfFeed.get(feedUrl) ?? []) this.#feedDenialsTo(guid, feedUrl);
  }

  #rememberGuid(feedUrl: string, showGuid: string): void {
    const guid = showGuid.toLowerCase();
    const guids = this.#guidsOfFeed.get(feedUrl);
    if (guids) guids.add(guid); else this.#guidsOfFeed.set(feedUrl, new Set([guid]));
    const feeds = this.#feedsByGuid.get(guid);
    if (feeds) feeds.add(feedUrl); else this.#feedsByGuid.set(guid, new Set([feedUrl]));
  }

  /**
   * A show (by guid, and a card's own feed) any of whose feeds is unchecked (too big to read whole):
   * for the whole show, or, given `itemGuid`, for that episode.
   */
  #guidUnchecked(showGuid: string, feedUrl = '', itemGuid?: string): boolean {
    const check = this.#deps.feedUnchecked;
    if (!check) return false;
    const guid = showGuid.toLowerCase();
    const feeds = new Set([...(feedUrl ? [feedUrl] : []), ...(this.#feedsOf.get(showGuid) ?? []).map((s) => s.feedUrl), ...(this.#feedsByGuid.get(guid) ?? [])]);
    return [...feeds].some((feed) => check(feed, itemGuid));
  }

  /** A show guid matched to a feed: any no read from that feed (by its address) is the guid's too, for good. */
  #feedDenialsTo(showGuid: string, feedUrl: string): void {
    if (this.#deniedFeeds.has(feedUrl)) this.deny(showGuid);
    const prefix = `${feedUrl}\u0001`;
    for (const key of this.#deniedFeedItems) if (key.startsWith(prefix)) this.deny(showGuid, key.slice(prefix.length));
  }

  /** A feed `showGuid` (and `itemGuid`, if given) was matched to: any no it says now is kept for good. */
  #noteDenials(showGuid: string, feedUrl: string, itemGuid?: string): void {
    if (this.#deps.publisherOff(feedUrl)) this.#deniedShows.add(showGuid.toLowerCase());
    if (itemGuid !== undefined && (this.#deps.episodeOff?.(feedUrl, itemGuid) ?? false)) this.#deniedEpisodes.add(episodeKey(showGuid, itemGuid));
  }

  #unmappedShown(which: NostrRow): boolean {
    return (this.#deps.unmappedNotes ?? SHOW_UNMAPPED_NOTES)[which];
  }

  /** A note on a show the TV has never matched to a feed: no publisher's no can be checked for it. */
  #unmapped(e: NostrEpisode): boolean {
    return e.from === 'note' && !e.feedUrl && !(this.#feedsOf.get(e.showGuid)?.length);
  }

  /**
   * The feeds a card may be on: its own (if any), and every feed its show guid has been matched
   * to so far (read now, so a dialog open on a note sees a match made since it opened).
   */
  #feedsFor(e: NostrEpisode): string[] {
    const known = (this.#feedsOf.get(e.showGuid) ?? []).map((s) => s.feedUrl);
    return e.feedUrl ? [e.feedUrl, ...known] : known;
  }

  /** The feed, as now held, says no to comments on this very episode (any feed the card may be on). */
  #episodeSaysNo(e: NostrEpisode): boolean {
    const off = this.#deps.episodeOff;
    return !!off && this.#feedsFor(e).some((feed) => off(feed, e.itemGuid));
  }

  /** Its show's publisher said no: its own feed, or any feed its show guid was named as. */
  #saidNo(e: NostrEpisode): boolean {
    return this.#feedsFor(e).some((feed) => this.#deps.publisherOff(feed));
  }

  /**
   * Every show the library has by this guid (not just the one a card is named from): each one's
   * no (and, given `itemGuid`, its no to that episode) is kept for good, and the show remembered,
   * so row and dialog checks see it, an open note's included.
   */
  #learnLibrary(showGuid: string, find: LocalFinder | null, itemGuid?: string): void {
    let shows: Show[] = [];
    try { shows = find?.shows(showGuid) ?? []; } catch { /* the library can't be read: nothing learnt from it */ }
    for (const s of shows) {
      this.#noteDenials(showGuid, s.key, itemGuid);
      this.#knowFeed(showGuid, { feedUrl: s.key, title: s.title, image: s.image, listed: false });
    }
  }

  #knowFeed(showGuid: string, show: KnownShow): void {
    const shows = this.#feedsOf.get(showGuid) ?? [];
    if (shows.some((s) => s.feedUrl === show.feedUrl)) return;
    this.#rememberGuid(show.feedUrl, showGuid);
    this.#feedDenialsTo(showGuid, show.feedUrl);
    this.#feedsOf.delete(showGuid);
    this.#feedsOf.set(showGuid, [...shows, show].slice(-4));
    for (const old of [...this.#feedsOf.keys()]) { if (this.#feedsOf.size <= MAX_KNOWN_SHOWS) break; this.#feedsOf.delete(old); }
  }

  #local(): LocalFinder | null {
    try { return this.#deps.local(); } catch { return null; } // the library can't be read: named by others, or shown as notes
  }

  /**
   * Only shows whose notes could be shown, checked before the cap: never a show whose publisher
   * is known to have said no (it would only fill the cap and be left out after). And when that is
   * few, a row that leaves out notes it can't check, with no Podcast Index to name more, reads
   * only the shows the library has or a guid was matched to before. Global traffic then can't
   * crowd them out of the cap.
   */
  #wanted(which: NostrRow, find: LocalFinder | null): (showGuid: string) => boolean {
    const knownOnly = !this.#unmappedShown(which) && !this.#deps.canResolve();
    return (guid) => {
      // The library's matches are remembered first, so a no found here also reaches a note
      // already open on this show (whose card had no feed).
      this.#learnLibrary(guid, find);
      const known = this.#feedsOf.get(guid) ?? [];
      if (this.#deniedShows.has(guid.toLowerCase()) || known.some((s) => this.#deniedFeeds.has(s.feedUrl) || this.#deps.publisherOff(s.feedUrl))) return false;
      // A row that leaves unchecked shows out: one whose show-wide no can't be checked isn't let in to fill the cap.
      if (!this.#unmappedShown(which) && this.#guidUnchecked(guid)) return false;
      return !knownOnly || known.length > 0;
    };
  }

  /**
   * A row as shown: once both rows' lookups are done (so a show either one matched is on both
   * rows' notes), what may be shown, at most ROW_SIZE. Done here, not as each row finishes, so a
   * note isn't dropped for want of a match the other row's lookup was about to make.
   */
  #finish(row: NostrEpisode[], which: NostrRow): NostrEpisode[] {
    // A show whose feed is unchecked (too big to read whole) is left out where unchecked notes are
    // (SHOW_UNMAPPED_NOTES): only as the rows are made, so a card shown or open stays.
    const unchecked = (e: NostrEpisode) => !this.#unmappedShown(which) && this.#guidUnchecked(e.showGuid, e.feedUrl, e.itemGuid);
    return row.map((e) => this.#withKnownFeed(e)).filter((e) => !this.#withheld(e, which) && !unchecked(e)).slice(0, ROW_SIZE);
  }

  /**
   * A note no one named, whose show guid some lookup (either row's) matched to a feed: that show,
   * to open (Open the show). The first feed matched, so the same note gets the same show in both rows.
   */
  #withKnownFeed(e: NostrEpisode): NostrEpisode {
    const known = e.from === 'note' && !e.feedUrl ? this.#feedsOf.get(e.showGuid)?.[0] : undefined;
    return known ? { ...e, feedUrl: known.feedUrl, showTitle: known.title, image: known.image, ...(known.listed ? { listed: true as const } : {}) } : e;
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
      const find = this.#local();
      // A note open now is checked against the library whether or not a relay sends it again.
      for (const e of this.#open) this.#learnLibrary(e.showGuid, find, e.itemGuid);
      const everyone = this.#row(fetchActivity({ relays, reader: this.#deps.reader, now: seconds, signal, wanted: this.#wanted('everyone', find) }), signal, find);
      const friends = me ? this.#friendsRow(me, seconds, signal, find) : Promise.resolve(null);
      const [all, mine] = await Promise.allSettled([everyone, friends]);
      if (signal.aborted && this.#running !== controller) return; // called off: another refresh, or Home gone
      // Both rows' lookups are done: a show either one matched goes on both rows' notes, so a note
      // in both opens the same show whichever row finished first; only then is each row cut.
      const shownAll = all.status === 'fulfilled' ? this.#finish(all.value, 'everyone') : null;
      const shownMine = mine.status === 'fulfilled' && mine.value ? this.#finish(mine.value, 'friends') : null;
      // Who: names and pictures (their own profiles, as for comments) of the people the cards that
      // will be shown display, and no one else. A note card shows its note's writer; a named card
      // in From people you follow, who wrote the newest (people[0]); one in On Nostr now, no one
      // (a count). On Nostr now's from its relays; From people you follow's from your relays only.
      if (!signal.aborted) {
        await Promise.all([
          shownAll ? this.#names(shownAll.map((e) => (e.from === 'note' ? e.note?.who : undefined)), relays, seconds, signal) : undefined,
          shownMine ? this.#names(shownMine.map((e) => (e.from === 'note' ? e.note?.who : e.people[0])), this.#deps.accountRelays(), seconds, signal) : undefined,
        ]);
        if (signal.aborted && this.#running !== controller) return;
      }
      // Cut short by the deadline: what was found by then is kept (the library's matches, the
      // notes), but it isn't taken as fresh, so the next refresh asks again.
      const cutShort = signal.aborted;
      if (shownAll) this.everyone = shownAll;
      if (shownMine && me === this.#deps.pubkey()) { this.friends = shownMine; this.friendsOf = me; }
      // Asked again sooner if neither row came, or either was cut short.
      if (!cutShort && (all.status === 'fulfilled' || mine.status === 'fulfilled')) { this.#at = this.#now(); this.#atFor = me; }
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
  async #friendsRow(me: string, now: number, signal: AbortSignal, find: LocalFinder | null): Promise<NostrEpisode[]> {
    const relays = this.#deps.accountRelays();
    if (!relays.length) return [];
    const follows = await fetchFollows(me, { relays, reader: this.#deps.reader, now, signal });
    signal.throwIfAborted();
    if (!follows.length) return [];
    return this.#row(fetchActivity({ relays, reader: this.#deps.reader, now, signal, authors: follows, wanted: this.#wanted('friends', find) }), signal, find);
  }

  async #names(people: (NostrPerson | undefined)[], relays: string[], now: number, signal: AbortSignal): Promise<void> {
    const wanted = [...new Set(people.filter((p): p is NostrPerson => !!p))];
    if (!wanted.length || signal.aborted) return;
    await addAuthors(wanted, { relays, reader: this.#deps.reader, profiles: new Map(), maxWaitMs: 4000, now, signal }).catch(() => undefined);
  }

  /**
   * The activity, newest first (not yet cut to ROW_SIZE, nor checked against matches the other
   * row may make: refresh does both, #finish): each named by the library, else by Podcast
   * Index (asked only if it can be), else shown as its newest note (one with no words: left out).
   * A show whose publisher said no (its feed, or what the TV last read of it), or an episode
   * whose feed said no, is left out, named or not: a note no one could name included, if its
   * show guid was ever named as that feed.
   */
  async #row(activity: Promise<Activity[]>, signal: AbortSignal, find: LocalFinder | null): Promise<NostrEpisode[]> {
    const list = (await activity).slice(0, MAX_RESOLVED_TRIES);
    const canResolve = this.#deps.canResolve();
    const found: (NostrEpisode | null)[] = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => {
      // Past the deadline the library still names what it can, and the rest are notes: only Podcast Index stops.
      while (next < list.length) {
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
        this.#learnLibrary(a.showGuid, find, a.itemGuid);
        if (held) this.#knowFeed(a.showGuid, { feedUrl: held.show.key, title: held.show.title, image: held.show.image, listed: false });
        if (held && (held.episode?.commentsOff || this.#deps.publisherOff(held.show.key))) continue;
        // An episode the feed gave no title names nothing: the card is the note.
        const localTitle = realTitle(held?.episode);
        if (held?.episode && localTitle) {
          found[i] = { ...base, from: 'local', feedUrl: held.show.key, showTitle: held.show.title, image: held.episode.image || held.show.image, title: localTitle, saved: { episode: held.episode, show: held.show } };
          continue;
        }
        if (canResolve && !signal.aborted) {
          try {
            const hit = await this.#deps.resolve(a.showGuid, a.itemGuid, signal);
            if (hit) {
              this.#noteDenials(a.showGuid, hit.show.feedUrl, a.itemGuid);
              this.#knowFeed(a.showGuid, { feedUrl: hit.show.feedUrl, title: hit.show.title, image: hit.show.image, listed: true });
            }
            if (hit && this.#deps.publisherOff(hit.show.feedUrl)) continue;
            const title = realTitle(hit?.episode);
            if (hit && title) {
              found[i] = { ...base, from: 'index', feedUrl: hit.show.feedUrl, showTitle: hit.show.title, image: hit.show.image, title };
              continue;
            }
            // Named without a title: shown as its note, on that show (Podcast Index listed it: public).
            if (hit && base.note) {
              found[i] = { ...base, from: 'note', feedUrl: hit.show.feedUrl, showTitle: hit.show.title, image: hit.show.image, title: '', listed: true };
              continue;
            }
          } catch { /* not named this time (or the deadline): shown as its note */ }
        }
        if (!base.note) continue;
        found[i] = { ...base, from: 'note', feedUrl: held?.show.key ?? '', showTitle: held?.show.title ?? '', image: held?.show.image ?? '', title: '' };
      }
    };
    await Promise.all(Array.from({ length: RESOLVING_AT_ONCE }, worker));
    // Mapped to known shows, checked and cut once both rows are in (refresh, #finish).
    return found.filter((e): e is NostrEpisode => !!e);
  }
}
