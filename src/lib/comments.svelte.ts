/**
 * Comments on an episode, from Nostr (read-only): the "Show comments from Nostr" setting, which
 * shows may be asked about, what is asked (the episode's own ids, nothing about the listener),
 * and a cache per episode for the session.
 *
 * Only shows known to be public are asked about: ones opened from a public directory (Apple or
 * Podcast Index: search, charts). A show added by address (typed, or from an OPML file) may be a
 * private, paid feed whose ids carry the listener's own code, so it is off until turned on on
 * its page, past a warning. publicGuid still checks every id on top.
 *
 * Each permission is its own storage key, written alone, so nothing written in one tab (opening
 * a directory show, say) can bring back what another tab switched off. Storage is read again
 * before every lookup, and another tab's change (the storage event) stops lookups at once.
 *
 * Each lookup has its own AbortController: switching off, the deadline, or the last screen
 * showing it going away (closed, or another episode) stops it at once.
 */
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { digest } from './digest.ts';
import { fetchComments, rootNoteId, type Author, type Comment, type CommentTarget, type RelayReader } from './nostr/comments.ts';
import { derivedPodcastGuid } from './feed/podcast-guid.ts';
import type { ParsedFeed } from './feed/parse.ts';
import { itemKey } from './nostr-local.ts';
import { publicGuid, publicShowGuid } from './public-links.ts';
import type { Episode, Show } from './types.ts';

/** Used only when no relays are set (NOSTR_RELAYS): two well-known public ones. */
export const FALLBACK_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol'];
/**
 * Read from for comments too, whatever is configured: Fountain's relay, where most podcast
 * comments are (Fountain's listeners write them there). Comments are only ever read from it;
 * nothing is posted there, and it is never asked about the signed-in account or its status
 * (those use the configured relays alone).
 */
export const COMMENT_RELAYS = ['wss://relay.fountain.fm'];
const MAX_RELAYS = 6;
/** The whole lookup (comments, then names) is stopped after this. */
export const COMMENTS_DEADLINE_MS = 12_000;
/** A failed lookup is tried again when the episode is opened after this long. */
export const RETRY_AFTER_MS = 60_000;
/** Directory shows remembered (the longest unopened are forgotten first). */
const MAX_LISTED = 2000;
/** Publishers' no, remembered per show: kept apart from (and far longer than) the listed shows. */
const MAX_DENIALS = 10_000;
/** Feeds too big to read whole, remembered (the oldest forgotten first). */
const MAX_UNCHECKED = 2000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Storage keys: each written on its own. */
export const ENABLED_KEY = 'sofa-podcasts:comments:enabled';
export const SHOW_KEY = 'sofa-podcasts:comments:show:';
export const LISTED_KEY = 'sofa-podcasts:comments:listed:';
/** A read of the show's feed said socialInteract protocol="disabled" for the whole show. */
export const PUBLISHER_OFF_KEY = 'sofa-podcasts:comments:publisherOff:';
/**
 * The latest read of the feed was too big to read whole: what of it was read (see Unchecked). By
 * the digest of the feed's address, holding digests of the episodes' guids: never the address
 * (a private feed's holds its subscriber's token) or a guid (a guid-less one is its audio address).
 */
export const UNCHECKED_KEY = 'sofa-podcasts:comments:unchecked:';
/** A development build's single record (never released): removed if found. */
const OLD_KEY = 'sofa-podcasts:comments';

/** Where a public show was found. */
export type Directory = 'itunes' | 'podcastindex';

/**
 * off: the setting is off. show-off: a show added by address, not turned on for. publisher-off:
 * the feed says no comments. unavailable: nothing safe to ask. Then loading, ready, failed, or
 * ready-partial: no relay finished in time, but some checked comments came (asked again later).
 */
export type CommentsStatus = 'off' | 'show-off' | 'publisher-off' | 'unchecked' | 'unavailable' | 'loading' | 'ready' | 'ready-partial' | 'failed';

/**
 * The one gate's answer (Comments.commentsGate): comments may be asked about ('open'), the
 * publisher said no for the whole show or for this episode, or it can't be checked.
 */
export type CommentsGate = 'open' | 'show-no' | 'episode-no' | 'unchecked';

/**
 * A feed's latest read was too big to read whole (ParsedFeed.oversized, or FeedTooBig): what of it
 * was read. `show`: the show's own details weren't all read, so its no can't be checked. `read`:
 * the episodes that were (itemKey); any other's no can't be checked.
 */
export interface Unchecked { show: boolean; read: ReadonlySet<string> }

export interface CommentsState {
  status: CommentsStatus;
  comments: Comment[];
}

export interface CommentsHandle {
  state: CommentsState;
  /** The screen showing it is done with it: the last one going stops a lookup still running. */
  release(): void;
}

export type CommentsStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

/** The app's wss relays (at most MAX_RELAYS), else a couple of well-known public ones: where comment authors' profiles are asked for. */
export function profileRelays(configured: readonly string[]): string[] {
  const wss = configured.filter((r) => { try { return new URL(r).protocol === 'wss:'; } catch { return false; } });
  const list = [...new Set(wss)].slice(0, MAX_RELAYS);
  return list.length ? list : [...FALLBACK_RELAYS];
}

/** The relays to read comments from: profileRelays, and Fountain's (COMMENT_RELAYS) either way. */
export function readRelays(configured: readonly string[]): string[] {
  return [...new Set([...profileRelays(configured), ...COMMENT_RELAYS])];
}

/**
 * The show's guid when its feed has none (no podcast:guid at all), for a show opened from a public
 * directory only: the directory's own (Podcast Index's podcastGuid), else the spec's, derived
 * from the listed feed address (a UUIDv5 of it). Never for a show added by address, even with
 * comments turned on: the derived one is a hash of the address, and a private feed's address
 * could be guessed back from it. A feed's own podcast:guid always wins (commentTarget).
 */
export function listedShowGuid(listed: { guid?: string } | null, showKey: string, show?: Show): string | undefined {
  if (!listed || !show || show.podcastGuid) return undefined;
  return listed.guid || derivedPodcastGuid(showKey) || undefined;
}

/**
 * What to ask the relays about this episode, or null when there is nothing safe to ask.
 * - The episode's id, only with the show's guid (a comment counts only with both: episode
 *   guids are reused, UUIDs included), and only if the guid may be said in public
 *   (publicGuid), exactly as the feed has it (a UUID also in lower case, the same id either way).
 *   The show's guid is its feed's podcast:guid; only a feed with none takes `listedGuid`
 *   (listedShowGuid: a directory show's).
 * - The socialInteract root note, if any: its replies count with or without a show guid. With
 *   no episode id to ask about, only the root is asked about; the episode's own ids are kept
 *   for matching here only (a reply naming another episode is left out), never sent.
 */
export function commentTarget(episode: Episode, show?: Show, listedGuid?: string): CommentTarget | null {
  const fallback = !show?.podcastGuid && listedGuid && UUID.test(listedGuid) ? listedGuid : undefined;
  const showGuid = show?.podcastGuid ? publicShowGuid(episode, show) : fallback;
  const rootId = rootNoteId(episode.nostrThread);
  const target: CommentTarget = { ids: [], showIds: showGuid ? [`podcast:guid:${showGuid.toLowerCase()}`] : [] };
  const guid = showGuid ? publicGuid(episode, show) : undefined;
  if (guid) target.ids = itemIds(guid);
  if (rootId) {
    target.rootId = rootId;
    if (!target.ids.length && episode.guid && episode.guid.length <= 2048) target.localIds = itemIds(episode.guid);
  }
  return target.ids.length || target.rootId ? target : null;
}

/** An episode guid as NIP-73 ids: exactly as written, and a UUID also in lower case. */
function itemIds(guid: string): string[] {
  return [...new Set([guid, ...(UUID.test(guid) ? [guid.toLowerCase()] : [])])].map((g) => `podcast:item:guid:${g}`);
}

export interface CommentsDeps {
  storage: CommentsStorage | null;
  /** The app's configured relays (NOSTR_RELAYS). */
  relays: () => readonly string[];
  reader: RelayReader;
  now?: () => number;
  deadlineMs?: number;
  /** The signed-in account (its key and how it is shown), if any: its own comments are shown so, never asked about. */
  own?: () => { pubkey: string; author: Author } | null;
  /** Tell the store when another tab changed storage (the storage event's key; null: cleared). */
  watchStorage?: (changed: (key: string | null) => void) => void;
}

interface Lookup {
  state: CommentsState;
  users: number;
  controller: AbortController;
  showKey: string;
  itemGuid: string;
  failedAt?: number;
}

const fixed = (status: CommentsStatus): CommentsHandle => ({ state: Object.freeze({ status, comments: [] }) as CommentsState, release: () => {} });

/** When a record was written (listed or publisher-off), for the cap: 0 if unreadable. */
function writtenAt(raw: string | null): number {
  try {
    const v = JSON.parse(raw ?? 'null') as { at?: unknown } | null;
    return v && typeof v.at === 'number' ? v.at : 0;
  } catch {
    return 0;
  }
}

function uncheckedFrom(raw: string | null): Unchecked | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { show?: unknown; read?: unknown };
    const read = Array.isArray(v.read) ? v.read.filter((k): k is string => typeof k === 'string') : [];
    return { show: v.show !== false, read: new Set(read) };
  } catch {
    return { show: true, read: new Set() }; // unreadable: nothing counts as read
  }
}

function listedFrom(raw: string | null): { from: Directory; at: number; guid?: string } | null {
  try {
    const v = JSON.parse(raw ?? 'null') as { from?: unknown; at?: unknown; guid?: unknown } | null;
    if (!v || (v.from !== 'itunes' && v.from !== 'podcastindex')) return null;
    const guid = typeof v.guid === 'string' && UUID.test(v.guid) ? v.guid.toLowerCase() : undefined;
    return { from: v.from, at: typeof v.at === 'number' ? v.at : 0, ...(guid ? { guid } : {}) };
  } catch {
    return null;
  }
}

export class Comments {
  /** "Show comments from Nostr". On unless switched off. */
  enabled = $state(true);
  /** Shows opened from a public directory, by show key (the feed address it was opened by). */
  listed = $state.raw<Record<string, Directory>>({});
  /** Shows added by address that comments were turned on for, on their page. */
  allowed = $state.raw<Record<string, true>>({});
  /**
   * Shows whose publisher said no for the whole show, on some read of its feed: every episode,
   * whatever copy of it, until a later read no longer says so. No episode's own thread outweighs it.
   */
  publisherOff = $state.raw<Record<string, true>>({});
  #deps: CommentsDeps;
  #lookups = new Map<string, Lookup>();
  #profiles = new Map<string, Author | null>();
  /** Publishers' no that couldn't be saved, with when: held for the session (see notePublisher). Reactive. */
  #heldDenials = new SvelteMap<string, number>();
  /** Feeds whose latest read was too big to read whole, by the digest of the address: saved, and read back at start (see noteUnchecked). Reactive. */
  #unchecked = new SvelteMap<string, Unchecked>();
  /**
   * The no's the app knows of elsewhere (Home's rows from Nostr: every feed read's no's, kept for
   * good, by address and by the guid notes name the show by): 'show', 'episode', or null. Set by
   * the app (ui/nostr-home.ts); consulted by the one gate (commentsGate). Reactive if it is.
   */
  deniedElsewhere?: (feedUrl: string, showGuid: string | undefined, itemGuid: string) => 'show' | 'episode' | null;

  constructor(deps: CommentsDeps) {
    this.#deps = deps;
    if (this.#read(OLD_KEY) !== null) this.#write(OLD_KEY, null);
    this.enabled = this.#storedEnabled();
    this.#evict(LISTED_KEY, MAX_LISTED);
    this.#evict(PUBLISHER_OFF_KEY, MAX_DENIALS);
    this.#evict(UNCHECKED_KEY, MAX_UNCHECKED);
    const listed: Record<string, Directory> = {};
    const allowed: Record<string, true> = {};
    const publisherOff: Record<string, true> = {};
    for (const key of this.#keys()) {
      if (key.startsWith(LISTED_KEY)) { const v = listedFrom(this.#read(key)); if (v) listed[key.slice(LISTED_KEY.length)] = v.from; }
      else if (key.startsWith(SHOW_KEY) && this.#read(key) === 'true') allowed[key.slice(SHOW_KEY.length)] = true;
      else if (key.startsWith(PUBLISHER_OFF_KEY)) publisherOff[key.slice(PUBLISHER_OFF_KEY.length)] = true;
      else if (key.startsWith(UNCHECKED_KEY)) { const v = uncheckedFrom(this.#read(key)); if (v) this.#unchecked.set(key.slice(UNCHECKED_KEY.length), v); }
    }
    this.listed = listed;
    this.allowed = allowed;
    this.publisherOff = publisherOff;
    deps.watchStorage?.((key) => this.storageChanged(key));
  }

  #read(key: string): string | null {
    try { return this.#deps.storage?.getItem(key) ?? null; } catch { return null; }
  }

  /** False if it could not be saved: no storage, or storage full or refused. */
  #write(key: string, value: string | null): boolean {
    const storage = this.#deps.storage;
    if (!storage) return false;
    try {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  /** Every key in storage now ([] if there is none, or it can't be read). */
  #keys(): string[] {
    const storage = this.#deps.storage;
    try {
      return Array.from({ length: storage?.length ?? 0 }, (_, i) => storage!.key(i)).filter((k): k is string => !!k);
    } catch {
      return [];
    }
  }

  /**
   * Keep at most `max` records under `prefix`, by the times stored with them (so every tab
   * writing to the same storage keeps to the one cap): the oldest go. The show keys let go.
   */
  #evict(prefix: string, max: number): string[] {
    const keys = this.#keys().filter((k) => k.startsWith(prefix));
    if (keys.length <= max) return []; // the usual case: nothing read or parsed
    const records = keys.map((k) => [k, writtenAt(this.#read(k))] as const);
    records.sort((a, b) => a[1] - b[1]);
    const gone = records.slice(0, records.length - max).map(([k]) => k);
    for (const k of gone) this.#write(k, null);
    return gone.map((k) => k.slice(prefix.length));
  }

  /** Without storage, this session's own records are capped: the first written go. */
  #capped<T>(record: Record<string, T>, key: string, value: T, max: number): Record<string, T> {
    const { [key]: _, ...rest } = record;
    const next: Record<string, T> = { ...rest, [key]: value };
    const keys = Object.keys(next);
    for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete next[k];
    return next;
  }

  #storedEnabled(): boolean {
    return this.#read(ENABLED_KEY) !== 'false';
  }

  /** As stored now (another tab may have changed it): opened from a directory, or turned on. */
  #storedAllowed(showKey: string): boolean {
    return !!listedFrom(this.#read(LISTED_KEY + showKey)) || this.#read(SHOW_KEY + showKey) === 'true';
  }

  #stopAll(which: (lookup: Lookup) => boolean = () => true): void {
    for (const [key, lookup] of this.#lookups) if (lookup.state.status === 'loading' && which(lookup)) this.#drop(key, lookup);
  }

  /**
   * Off stops every lookup still running; nothing more is asked of any relay. False if it could
   * not be saved: Off still holds for this session (it fails closed), but not after a restart;
   * On that can't be saved stays as it was.
   */
  setEnabled(on: boolean): boolean {
    const saved = this.#write(ENABLED_KEY, String(on));
    // Off holds now whatever was saved; On holds only if saved (else whatever storage says).
    this.enabled = on && (saved || this.#storedEnabled());
    if (!this.enabled) this.#stopAll();
    return saved;
  }

  /**
   * The show was opened from a public directory (search, charts): its ids are public. Writes its
   * own key, with the time (and the directory's guid for it, if it gave one: a UUID); past
   * MAX_LISTED, the longest unopened go (by the stored times).
   */
  markListed(showKey: string, from: Directory, podcastGuid?: string): void {
    if (!showKey) return;
    const guid = podcastGuid && UUID.test(podcastGuid) ? podcastGuid.toLowerCase() : undefined;
    if (!this.#write(LISTED_KEY + showKey, JSON.stringify({ from, at: this.#now(), ...(guid ? { guid } : {}) }))) {
      this.listed = this.#capped(this.listed, showKey, from, MAX_LISTED);
      return;
    }
    const next = { ...this.listed, [showKey]: from };
    for (const gone of this.#evict(LISTED_KEY, MAX_LISTED)) delete next[gone];
    this.listed = next;
  }

  /**
   * A read of the show's feed from the network: does its channel say protocol="disabled"? This
   * record is the one word on it: kept until a later read of the whole feed no longer says so (a
   * read too big to read whole may add a no, never lift one: the app's onRead). Library.onRead
   * calls this as each fetch completes; a saved read handed back (Subscribe) never does.
   */
  notePublisher(showKey: string, off: boolean): void {
    if (!showKey) return;
    if (off) {
      if (this.#write(PUBLISHER_OFF_KEY + showKey, JSON.stringify({ at: this.#now() }))) {
        this.#heldDenials.delete(showKey); // saved now: storage holds it
        this.publisherOff = { ...this.publisherOff, [showKey]: true as const };
      } else {
        // Not saved (storage full or refused): held for this session whatever storage says
        // later. A fresh start loses it until the feed is read again (an accepted residual).
        this.#heldDenials.set(showKey, this.#now());
      }
      this.#evictDenials();
      this.#stopAll((l) => l.showKey === showKey);
    } else if (this.publisherOff[showKey] || this.#heldDenials.has(showKey) || this.#read(PUBLISHER_OFF_KEY + showKey) !== null) {
      // If the removal can't be saved, the stored no still holds (it fails closed).
      this.#write(PUBLISHER_OFF_KEY + showKey, null);
      this.#heldDenials.delete(showKey);
      const { [showKey]: _, ...rest } = this.publisherOff;
      this.publisherOff = rest;
    }
  }

  /**
   * At most MAX_DENIALS publishers' no in effect, saved and held together: past that, the oldest
   * go, whichever kind they are (by the later of the times stored and held with them). A soft
   * bound: another tab's writes are not counted until this tab writes one.
   */
  #evictDenials(): void {
    let size = 0;
    try { size = this.#deps.storage?.length ?? 0; } catch { /* unreadable: counted as empty */ }
    if (size + this.#heldDenials.size <= MAX_DENIALS) return; // the usual case: no key read at all
    const stored = this.#keys().filter((k) => k.startsWith(PUBLISHER_OFF_KEY)).map((k) => k.slice(PUBLISHER_OFF_KEY.length));
    const saved = new Set(stored);
    const heldOnly = [...this.#heldDenials.keys()].filter((show) => !saved.has(show));
    const over = stored.length + heldOnly.length - MAX_DENIALS;
    if (over <= 0) return; // the usual case: nothing read or parsed
    const all = [
      ...stored.map((show) => ({ show, at: Math.max(writtenAt(this.#read(PUBLISHER_OFF_KEY + show)), this.#heldDenials.get(show) ?? 0), saved: true })),
      ...heldOnly.map((show) => ({ show, at: this.#heldDenials.get(show) ?? 0, saved: false })),
    ].sort((a, b) => a.at - b.at);
    const next = { ...this.publisherOff };
    for (const { show, saved: wasSaved } of all.slice(0, over)) {
      if (wasSaved) this.#write(PUBLISHER_OFF_KEY + show, null);
      this.#heldDenials.delete(show);
      delete next[show];
    }
    this.publisherOff = next;
  }

  #isPublisherOff(showKey: string): boolean {
    return !!this.publisherOff[showKey] || this.#heldDenials.has(showKey) || this.#read(PUBLISHER_OFF_KEY + showKey) !== null;
  }

  /**
   * A read of a feed from the network (Library.onRead, as each completes). Its show-wide no is
   * the one word (notePublisher), but a read too big to read whole (oversized) may add a no,
   * never lift one: only a read of the whole feed can. And such a read is unchecked (saved, so it
   * holds after a restart): the episodes it kept were read whole and can be checked, any other
   * can't, nor the whole show if its own details were cut too. A read of the whole feed clears it.
   */
  noteRead(parsed: ParsedFeed): void {
    const key = parsed.show.key, off = parsed.show.commentsOff === true;
    if (off || !parsed.oversized) this.notePublisher(key, off);
    this.noteUnchecked(key, parsed.oversized ? { show: parsed.oversized.channel, read: parsed.episodes.map((e) => e.guid) } : null);
  }

  /**
   * A read of the feed (`feedUrl`): too big to read whole (`part`: what of it was read), or read
   * whole (null), which is the only thing that clears it. Saved, so it holds after a restart; one
   * that can't be saved still holds for this session. Not a no: unchecked (see Unchecked).
   */
  noteUnchecked(feedUrl: string, part: { show: boolean; read: readonly string[] } | null): void {
    if (!feedUrl) return;
    const feed = digest(feedUrl);
    if (!part) {
      if (!this.#unchecked.has(feed) && this.#read(UNCHECKED_KEY + feed) === null) return;
      this.#write(UNCHECKED_KEY + feed, null);
      this.#unchecked.delete(feed);
      return;
    }
    const read = [...new Set(part.read.map((guid) => digest(itemKey(guid))))];
    this.#unchecked.set(feed, { show: part.show, read: new Set(read) });
    if (this.#write(UNCHECKED_KEY + feed, JSON.stringify({ at: this.#now(), show: part.show, read }))) {
      for (const gone of this.#evict(UNCHECKED_KEY, MAX_UNCHECKED)) this.#unchecked.delete(gone);
    }
    this.#stopAll((l) => l.showKey === feedUrl && this.feedUnchecked(feedUrl, l.itemGuid));
  }

  /**
   * Can't this feed's no be checked (its latest read too big to read whole)? For the whole show
   * (no `itemGuid`), or for this episode: unless it was among those read. Reactive.
   */
  feedUnchecked(feedUrl: string, itemGuid?: string): boolean {
    const part = this.#unchecked.get(digest(feedUrl));
    if (!part) return false;
    return part.show || (itemGuid !== undefined && !part.read.has(digest(itemKey(itemGuid))));
  }

  /**
   * THE ONE GATE: may comments on this episode be asked about? Every lookup (Details, and Now
   * playing: Up next, Continue listening, all through open) and opening an episode from Home's
   * rows from Nostr asks this, and nothing else. It consults, by the feed's address, the show's
   * guid and the episode's guid: the publisher's no (this store), every no the app knows of
   * elsewhere (deniedElsewhere: Home's, kept for good), the copy in hand's own no, if given, and
   * whether the feed could be read whole (feedUnchecked). A no outweighs unchecked. Reactive.
   */
  commentsGate(feedUrl: string, showGuid: string | undefined, itemGuid: string, copy?: { commentsOff?: boolean }): CommentsGate {
    if (this.#isPublisherOff(feedUrl)) return 'show-no';
    const elsewhere = this.deniedElsewhere?.(feedUrl, showGuid, itemGuid) ?? null;
    if (elsewhere === 'show') return 'show-no';
    if (elsewhere === 'episode' || copy?.commentsOff) return 'episode-no';
    return this.feedUnchecked(feedUrl, itemGuid) ? 'unchecked' : 'open';
  }

  /** The one gate, yes or no (commentsGate). */
  mayQueryComments(feedUrl: string, showGuid: string | undefined, itemGuid: string, copy?: { commentsOff?: boolean }): boolean {
    return this.commentsGate(feedUrl, showGuid, itemGuid, copy) === 'open';
  }

  /** Has this show's publisher said no to comments (its feed, as last read)? */
  publisherSaysNo(showKey: string): boolean {
    return this.#isPublisherOff(showKey);
  }

  /** The guid notes name a directory show by when its feed has none of its own (listedShowGuid), as stored now. */
  listedGuid(showKey: string, show?: Show): string | undefined {
    return listedShowGuid(listedFrom(this.#read(LISTED_KEY + showKey)), showKey, show);
  }

  isListed(showKey: string): boolean {
    return !!this.listed[showKey];
  }

  /**
   * Is this show known to be public, so its ids may be said in public (a zap request names them
   * as comments ask about them)? The same check as for comments: opened from a public directory,
   * or turned on on its page past the warning, as stored now.
   */
  idsArePublic(showKey: string): boolean {
    return this.showAllowed(showKey) && this.#storedAllowed(showKey);
  }

  /** May this show's episodes be asked about? */
  showAllowed(showKey: string): boolean {
    return !!this.listed[showKey] || !!this.allowed[showKey];
  }

  /**
   * "Show Nostr comments for this show", for a show added by address. Writes only its own key.
   * False if it could not be saved. Turning on then leaves it off; turning off still holds for
   * this session (it fails closed), though the saved yes may come back on the next start.
   */
  setShowAllowed(showKey: string, on: boolean): boolean {
    const saved = this.#write(SHOW_KEY + showKey, on ? 'true' : null);
    if (!saved && on) return false;
    const { [showKey]: _, ...rest } = this.allowed;
    this.allowed = on ? { ...rest, [showKey]: true } : rest;
    if (!on && !this.listed[showKey]) this.#stopAll((l) => l.showKey === showKey);
    return saved;
  }

  /** Another tab changed storage: take it in, and stop whatever it no longer allows. */
  storageChanged(key: string | null): void {
    if (key === null || key === ENABLED_KEY) {
      this.enabled = this.#storedEnabled();
      if (!this.enabled) this.#stopAll();
    }
    if (key === null || key.startsWith(SHOW_KEY) || key.startsWith(LISTED_KEY)) {
      const shows = key === null ? [...new Set([...Object.keys(this.allowed), ...Object.keys(this.listed), ...[...this.#lookups.values()].map((l) => l.showKey)])]
        : [key.slice((key.startsWith(SHOW_KEY) ? SHOW_KEY : LISTED_KEY).length)];
      for (const show of shows) {
        const allowed = this.#read(SHOW_KEY + show) === 'true', listed = listedFrom(this.#read(LISTED_KEY + show));
        if (allowed !== !!this.allowed[show]) { const { [show]: _, ...rest } = this.allowed; this.allowed = allowed ? { ...rest, [show]: true } : rest; }
        if ((listed?.from ?? null) !== (this.listed[show] ?? null)) { const { [show]: _, ...rest } = this.listed; this.listed = listed ? { ...rest, [show]: listed.from } : rest; }
        if (!allowed && !listed) this.#stopAll((l) => l.showKey === show);
      }
    }
    if (key === null || key.startsWith(UNCHECKED_KEY)) {
      const feeds = key === null ? [...new Set([...this.#unchecked.keys(), ...this.#keys().filter((k) => k.startsWith(UNCHECKED_KEY)).map((k) => k.slice(UNCHECKED_KEY.length))])] : [key.slice(UNCHECKED_KEY.length)];
      for (const feed of feeds) {
        const part = uncheckedFrom(this.#read(UNCHECKED_KEY + feed));
        // A whole storage clear (key null) clears nothing here: what this tab knows still holds.
        if (part) this.#unchecked.set(feed, part); else if (key !== null) this.#unchecked.delete(feed);
        if (part) this.#stopAll((l) => digest(l.showKey) === feed && this.feedUnchecked(l.showKey, l.itemGuid));
      }
    }
    if (key === null || key.startsWith(PUBLISHER_OFF_KEY)) {
      const shows = key === null ? [...new Set([...Object.keys(this.publisherOff), ...[...this.#lookups.values()].map((l) => l.showKey)])] : [key.slice(PUBLISHER_OFF_KEY.length)];
      for (const show of shows) {
        const off = this.#read(PUBLISHER_OFF_KEY + show) !== null;
        // Its own record removed in another tab: a later read lifted it, here too. (A whole
        // storage clear, key null, is no lift: a no held for this session stays.)
        if (!off && key !== null) this.#heldDenials.delete(show);
        if (!off && this.#heldDenials.has(show)) continue;
        if (off === !!this.publisherOff[show]) continue;
        const { [show]: _, ...rest } = this.publisherOff;
        this.publisherOff = off ? { ...rest, [show]: true } : rest;
        if (off) this.#stopAll((l) => l.showKey === show);
      }
    }
  }

  /**
   * The comments on an episode (reactive), for a screen that shows them; call `release` when it
   * no longer does. The first ask in a session looks them up; later asks share the answer.
   * Off, a show not allowed, the one gate saying no or unchecked (commentsGate), or nothing safe
   * to ask: no request at all. Pass the library's latest copy of the episode.
   */
  open(episode: Episode, show?: Show): CommentsHandle {
    const showKey = show?.key ?? episode.showKey;
    // The reactive copies, so a screen follows changes; then storage itself decides.
    if (!this.enabled || !this.#storedEnabled()) return fixed('off');
    // The one gate, by every address the episode goes by (the show's, and its own if another).
    // For the show, the record from the latest read of its feed is the one word: never a show
    // copy, which may be old (and could bring back a no since lifted, or miss a newer one).
    const showGuid = show?.podcastGuid || this.listedGuid(showKey, show);
    const gates = [...new Set([showKey, episode.showKey])].map((feed) => this.commentsGate(feed, showGuid, episode.guid, episode));
    if (gates.some((g) => g === 'show-no' || g === 'episode-no')) return fixed('publisher-off');
    if (gates.includes('unchecked')) return fixed('unchecked');
    if (!this.showAllowed(showKey) || !this.#storedAllowed(showKey)) return fixed('show-off');
    // A feed with no podcast:guid of its own: a directory show's guid (stored, so as listed now).
    const target = commentTarget(episode, show, listedShowGuid(listedFrom(this.#read(LISTED_KEY + showKey)), showKey, show));
    if (!target) return fixed('unavailable');
    // Per episode as this library knows it: two feeds never share a lookup, whatever their ids.
    const key = `${episode.id}\u0001${JSON.stringify(target)}`;
    return untrack(() => {
      let lookup = this.#lookups.get(key);
      // Not the final word (failed, or partial): asked again a minute later.
      if ((lookup?.state.status === 'failed' || lookup?.state.status === 'ready-partial') && this.#now() - (lookup.failedAt ?? 0) >= RETRY_AFTER_MS) lookup = undefined;
      lookup ??= this.#start(key, target, showKey, episode.guid);
      lookup.users++;
      const held = lookup;
      let released = false;
      return { state: held.state, release: () => { if (!released) { released = true; this.#release(key, held); } } };
    });
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #start(key: string, target: CommentTarget, showKey: string, itemGuid: string): Lookup {
    const state = $state<CommentsState>({ status: 'loading', comments: [] });
    const lookup: Lookup = { state, users: 0, controller: new AbortController(), showKey, itemGuid };
    this.#lookups.set(key, lookup);
    void this.#load(key, target, lookup);
    return lookup;
  }

  /** Let go; a moment later (a screen redrawn with the same episode takes it straight back), stop it if nobody holds it. */
  #release(key: string, lookup: Lookup): void {
    lookup.users--;
    queueMicrotask(() => { if (lookup.users <= 0 && lookup.state.status === 'loading') this.#drop(key, lookup); });
  }

  /** Stop it, and forget it: asked again later, it starts afresh. */
  #drop(key: string, lookup: Lookup): void {
    if (this.#lookups.get(key) === lookup) this.#lookups.delete(key);
    lookup.controller.abort();
  }

  async #load(key: string, target: CommentTarget, lookup: Lookup): Promise<void> {
    const { signal } = lookup.controller;
    const timer = setTimeout(() => lookup.controller.abort(new Error('Took too long')), this.#deps.deadlineMs ?? COMMENTS_DEADLINE_MS);
    try {
      const { comments, complete } = await fetchComments(target, {
        relays: readRelays(this.#deps.relays()),
        // Read as the profile question is put: who is signed in, and the relays, then.
        profileRelays: () => profileRelays(this.#deps.relays()),
        own: () => this.#deps.own?.() ?? null,
        reader: this.#deps.reader,
        profiles: this.#profiles,
        now: Math.floor(this.#now() / 1000),
        signal,
      });
      if (signal.aborted) throw new Error('Stopped');
      lookup.state.comments = comments;
      if (!complete) lookup.failedAt = this.#now();
      lookup.state.status = complete ? 'ready' : 'ready-partial';
    } catch {
      // Still wanted (the deadline, no relay answered or finished): say so quietly, and try
      // again a minute later. Dropped: nobody is looking.
      if (this.#lookups.get(key) === lookup) {
        lookup.failedAt = this.#now();
        lookup.state.status = 'failed';
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
