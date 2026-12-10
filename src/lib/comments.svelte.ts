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
import { fetchComments, rootNoteId, type Author, type Comment, type CommentTarget, type RelayReader } from './nostr/comments.ts';
import { publicGuid, publicShowGuid } from './public-links.ts';
import type { Episode, Show } from './types.ts';

/** Used only when no relays are set (NOSTR_RELAYS): two well-known public ones. */
export const FALLBACK_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol'];
const MAX_RELAYS = 6;
/** The whole lookup (comments, then names) is stopped after this. */
export const COMMENTS_DEADLINE_MS = 12_000;
/** A failed lookup is tried again when the episode is opened after this long. */
export const RETRY_AFTER_MS = 60_000;
/** Directory shows remembered (the longest unopened are forgotten first). */
const MAX_LISTED = 2000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Storage keys: each written on its own. */
export const ENABLED_KEY = 'sofa-podcasts:comments:enabled';
export const SHOW_KEY = 'sofa-podcasts:comments:show:';
export const LISTED_KEY = 'sofa-podcasts:comments:listed:';
/** A development build's single record (never released): removed if found. */
const OLD_KEY = 'sofa-podcasts:comments';

/** Where a public show was found. */
export type Directory = 'itunes' | 'podcastindex';

/**
 * off: the setting is off. show-off: a show added by address, not turned on for. publisher-off:
 * the feed says no comments. unavailable: nothing safe to ask. Then loading, ready, failed, or
 * ready-partial: no relay finished in time, but some checked comments came (asked again later).
 */
export type CommentsStatus = 'off' | 'show-off' | 'publisher-off' | 'unavailable' | 'loading' | 'ready' | 'ready-partial' | 'failed';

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

/** The relays to read from: the app's wss ones, else a couple of well-known public relays. */
export function readRelays(configured: readonly string[]): string[] {
  const wss = configured.filter((r) => { try { return new URL(r).protocol === 'wss:'; } catch { return false; } });
  const list = [...new Set(wss)].slice(0, MAX_RELAYS);
  return list.length ? list : [...FALLBACK_RELAYS];
}

/**
 * What to ask the relays about this episode, or null when there is nothing safe to ask.
 * - The episode's id, only with the show's podcast:guid (a comment counts only with both:
 *   episode guids are reused, UUIDs included), and only if the guid may be said in public
 *   (publicGuid), exactly as the feed has it (a UUID also in lower case, the same id either way).
 * - The socialInteract root note, if any: its replies count with or without a show guid (then
 *   only the root is asked about).
 */
export function commentTarget(episode: Episode, show?: Show): CommentTarget | null {
  const showGuid = publicShowGuid(episode, show);
  const rootId = rootNoteId(episode.nostrThread);
  if (!showGuid) return rootId ? { ids: [], showIds: [], rootId } : null;
  const guid = publicGuid(episode, show);
  const target: CommentTarget = { ids: [], showIds: [`podcast:guid:${showGuid.toLowerCase()}`] };
  if (guid) target.ids = [...new Set([guid, ...(UUID.test(guid) ? [guid.toLowerCase()] : [])])].map((g) => `podcast:item:guid:${g}`);
  if (rootId) target.rootId = rootId;
  return target.ids.length || target.rootId ? target : null;
}

export interface CommentsDeps {
  storage: CommentsStorage | null;
  /** The app's configured relays (NOSTR_RELAYS). */
  relays: () => readonly string[];
  reader: RelayReader;
  now?: () => number;
  deadlineMs?: number;
  /** Tell the store when another tab changed storage (the storage event's key; null: cleared). */
  watchStorage?: (changed: (key: string | null) => void) => void;
}

interface Lookup {
  state: CommentsState;
  users: number;
  controller: AbortController;
  showKey: string;
  failedAt?: number;
}

const fixed = (status: CommentsStatus): CommentsHandle => ({ state: Object.freeze({ status, comments: [] }) as CommentsState, release: () => {} });

function listedFrom(raw: string | null): { from: Directory; at: number } | null {
  try {
    const v = JSON.parse(raw ?? 'null') as { from?: unknown; at?: unknown } | null;
    return v && (v.from === 'itunes' || v.from === 'podcastindex') ? { from: v.from, at: typeof v.at === 'number' ? v.at : 0 } : null;
  } catch {
    return null;
  }
}

export class Comments {
  /** "Show comments from Nostr". On unless switched off. */
  enabled = $state(true);
  /** Shows opened from a public directory, by show key (the feed address it was opened by). */
  listed = $state<Record<string, Directory>>({});
  /** Shows added by address that comments were turned on for, on their page. */
  allowed = $state<Record<string, true>>({});
  #deps: CommentsDeps;
  #lookups = new Map<string, Lookup>();
  #profiles = new Map<string, Author | null>();
  /** When each directory show was last opened: the oldest go first beyond MAX_LISTED. */
  #listedAt = new Map<string, number>();

  constructor(deps: CommentsDeps) {
    this.#deps = deps;
    if (this.#read(OLD_KEY) !== null) this.#write(OLD_KEY, null);
    this.enabled = this.#storedEnabled();
    const listed: [string, { from: Directory; at: number }][] = [];
    const allowed: Record<string, true> = {};
    try {
      const keys = Array.from({ length: deps.storage?.length ?? 0 }, (_, i) => deps.storage!.key(i)).filter((k): k is string => !!k);
      for (const key of keys) {
        if (key.startsWith(LISTED_KEY)) { const v = listedFrom(deps.storage!.getItem(key)); if (v) listed.push([key.slice(LISTED_KEY.length), v]); }
        else if (key.startsWith(SHOW_KEY) && deps.storage!.getItem(key) === 'true') allowed[key.slice(SHOW_KEY.length)] = true;
      }
    } catch { /* storage unreadable: nothing remembered */ }
    listed.sort((a, b) => b[1].at - a[1].at);
    for (const [key] of listed.slice(MAX_LISTED)) this.#write(LISTED_KEY + key, null);
    this.listed = Object.fromEntries(listed.slice(0, MAX_LISTED).map(([key, v]) => [key, v.from]));
    for (const [key, v] of listed.slice(0, MAX_LISTED)) this.#listedAt.set(key, v.at);
    this.allowed = allowed;
    deps.watchStorage?.((key) => this.storageChanged(key));
  }

  #read(key: string): string | null {
    try { return this.#deps.storage?.getItem(key) ?? null; } catch { return null; }
  }

  /** False if it could not be saved (storage full, or refused). */
  #write(key: string, value: string | null): boolean {
    try {
      if (value === null) this.#deps.storage?.removeItem(key);
      else this.#deps.storage?.setItem(key, value);
      return true;
    } catch {
      return false;
    }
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

  /** Off stops every lookup still running; nothing more is asked of any relay. */
  setEnabled(on: boolean): void {
    this.enabled = on;
    this.#write(ENABLED_KEY, String(on));
    if (!on) this.#stopAll();
  }

  /** The show was opened from a public directory (search, charts): its ids are public. Writes only its own key. */
  markListed(showKey: string, from: Directory): void {
    if (!showKey) return;
    const at = this.#now();
    this.#write(LISTED_KEY + showKey, JSON.stringify({ from, at }));
    this.#listedAt.delete(showKey);
    this.#listedAt.set(showKey, at);
    const next = { ...this.listed, [showKey]: from };
    // Beyond the cap, the longest unopened goes (its own key only).
    while (this.#listedAt.size > MAX_LISTED) {
      let oldest = '', when = Infinity;
      for (const [key, t] of this.#listedAt) if (t < when) { oldest = key; when = t; }
      this.#listedAt.delete(oldest);
      delete next[oldest];
      this.#write(LISTED_KEY + oldest, null);
    }
    this.listed = next;
  }

  isListed(showKey: string): boolean {
    return !!this.listed[showKey];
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
  }

  /**
   * The comments on an episode (reactive), for a screen that shows them; call `release` when it
   * no longer does. The first ask in a session looks them up; later asks share the answer.
   * Off, a show not allowed, the publisher's no, or nothing safe to ask: no request at all.
   * Pass the library's latest copy of the episode (a feed read since may have said no), and
   * `current` only if that copy is in the latest read of its feed.
   */
  open(episode: Episode, show?: Show, { current = false }: { current?: boolean } = {}): CommentsHandle {
    const showKey = show?.key ?? episode.showKey;
    // The reactive copies, so a screen follows changes; then storage itself decides.
    if (!this.enabled || !this.#storedEnabled()) return fixed('off');
    // The episode's own no, or the show's (kept on the show, so it holds for any copy of an
    // episode, even one the feed no longer lists). Only a copy from the latest read of the feed
    // that names its own thread says otherwise: in doubt, the publisher's no wins.
    if (episode.commentsOff || (show?.commentsOff && !(current && episode.nostrThread))) return fixed('publisher-off');
    if (!this.showAllowed(showKey) || !this.#storedAllowed(showKey)) return fixed('show-off');
    const target = commentTarget(episode, show);
    if (!target) return fixed('unavailable');
    // Per episode as this library knows it: two feeds never share a lookup, whatever their ids.
    const key = `${episode.id}\u0001${JSON.stringify(target)}`;
    return untrack(() => {
      let lookup = this.#lookups.get(key);
      // Not the final word (failed, or partial): asked again a minute later.
      if ((lookup?.state.status === 'failed' || lookup?.state.status === 'ready-partial') && this.#now() - (lookup.failedAt ?? 0) >= RETRY_AFTER_MS) lookup = undefined;
      lookup ??= this.#start(key, target, showKey);
      lookup.users++;
      const held = lookup;
      let released = false;
      return { state: held.state, release: () => { if (!released) { released = true; this.#release(key, held); } } };
    });
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #start(key: string, target: CommentTarget, showKey: string): Lookup {
    const state = $state<CommentsState>({ status: 'loading', comments: [] });
    const lookup: Lookup = { state, users: 0, controller: new AbortController(), showKey };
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
