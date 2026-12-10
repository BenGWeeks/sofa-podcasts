/**
 * Comments on an episode, from Nostr (read-only): the "Show comments from Nostr" setting, which
 * shows may be asked about, what is asked (the episode's own ids, nothing about the listener),
 * and a cache per episode for the session.
 *
 * Only shows known to be public are asked about: ones added from a public directory (Apple or
 * Podcast Index: search, charts), recorded when opened from there. A show added by its address
 * (typed, or from an OPML file) may be a private, paid feed whose ids carry the listener's own
 * code, so it is off until turned on on its page. publicGuid still checks every id on top.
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
const RETRY_AFTER_MS = 60_000;
/** Directory shows remembered (the oldest are forgotten first). */
const MAX_LISTED = 2000;
const KEY = 'sofa-podcasts:comments';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Where a public show was found. */
export type Directory = 'itunes' | 'podcastindex';

/**
 * off: the setting is off. show-off: a show added by address, not turned on for. publisher-off:
 * the feed says no comments. unavailable: nothing safe to ask. Then loading, ready or failed.
 */
export type CommentsStatus = 'off' | 'show-off' | 'publisher-off' | 'unavailable' | 'loading' | 'ready' | 'failed';

export interface CommentsState {
  status: CommentsStatus;
  comments: Comment[];
}

export interface CommentsHandle {
  state: CommentsState;
  /** The screen showing it is done with it: the last one going stops a lookup still running. */
  release(): void;
}

/** The relays to read from: the app's wss ones, else a couple of well-known public relays. */
export function readRelays(configured: readonly string[]): string[] {
  const wss = configured.filter((r) => { try { return new URL(r).protocol === 'wss:'; } catch { return false; } });
  const list = [...new Set(wss)].slice(0, MAX_RELAYS);
  return list.length ? list : [...FALLBACK_RELAYS];
}

const hostOf = (address: string | undefined): string => {
  try { return address ? new URL(address).hostname.replace(/^www\./, '').toLowerCase() : ''; } catch { return ''; }
};

/**
 * What to ask the relays about this episode, or null when there is nothing safe to ask.
 * - Its NIP-73 id, only if the guid may be said in public (publicGuid), exactly as the feed has
 *   it; a UUID also in lower case (the same id either way, and apps write it both ways).
 * - A guid that is not unique by itself (not a UUID, nor a web address on the show's own site)
 *   counts only on notes that also name the show's podcast:guid; without one, it is not asked.
 * - The show's id, to leave out notes that name another show; and the socialInteract root note.
 */
export function commentTarget(episode: Episode, show?: Show): CommentTarget | null {
  const guid = publicGuid(episode, show);
  const showGuid = publicShowGuid(episode, show);
  const rootId = rootNoteId(episode.nostrThread);
  const target: CommentTarget = { ids: [] };
  if (showGuid) target.showIds = [`podcast:guid:${showGuid.toLowerCase()}`];
  if (guid) {
    const uuid = UUID.test(guid);
    const host = /^https:\/\//i.test(guid) ? hostOf(guid) : '';
    const ownSite = !!host && [show?.link, show?.feedUrl, episode.showKey, episode.link].some((address) => hostOf(address) === host);
    if (uuid) target.ids = [...new Set([guid, guid.toLowerCase()])].map((g) => `podcast:item:guid:${g}`);
    else if (ownSite) target.ids = [`podcast:item:guid:${guid}`];
    else if (showGuid) { target.ids = [`podcast:item:guid:${guid}`]; target.requireShow = true; }
  }
  if (rootId) target.rootId = rootId;
  return target.ids.length || target.rootId ? target : null;
}

export interface CommentsDeps {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** The app's configured relays (NOSTR_RELAYS). */
  relays: () => readonly string[];
  reader: RelayReader;
  now?: () => number;
  deadlineMs?: number;
}

interface Lookup {
  state: CommentsState;
  users: number;
  controller: AbortController;
  showKey: string;
  failedAt?: number;
}

const fixed = (status: CommentsStatus): CommentsHandle => ({ state: Object.freeze({ status, comments: [] }) as CommentsState, release: () => {} });

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

export class Comments {
  /** "Show comments from Nostr". On unless switched off. */
  enabled = $state(true);
  /** Shows added from a public directory, by show key (the feed address it was opened by). */
  listed = $state<Record<string, Directory>>({});
  /** Shows added by address that comments were turned on for, on their page. */
  allowed = $state<Record<string, true>>({});
  #deps: CommentsDeps;
  #lookups = new Map<string, Lookup>();
  #profiles = new Map<string, Author | null>();

  constructor(deps: CommentsDeps) {
    this.#deps = deps;
    try {
      const saved = record(JSON.parse(deps.storage?.getItem(KEY) ?? 'null'));
      this.enabled = saved.show !== false;
      this.listed = Object.fromEntries(Object.entries(record(saved.listed)).filter((e): e is [string, Directory] => e[1] === 'itunes' || e[1] === 'podcastindex'));
      this.allowed = Object.fromEntries(Object.entries(record(saved.shows)).filter(([, v]) => v === true)) as Record<string, true>;
    } catch { /* defaults */ }
  }

  #save(): void {
    try { this.#deps.storage?.setItem(KEY, JSON.stringify({ show: this.enabled, listed: this.listed, shows: this.allowed })); } catch { /* kept for this session */ }
  }

  /** Off stops every lookup still running; nothing more is asked of any relay. */
  setEnabled(on: boolean): void {
    this.enabled = on;
    this.#save();
    if (!on) for (const [key, lookup] of this.#lookups) if (lookup.state.status === 'loading') this.#drop(key, lookup);
  }

  /** The show was opened from a public directory (search, charts): its ids are public. */
  markListed(showKey: string, from: Directory): void {
    if (!showKey || this.listed[showKey] === from) return;
    const { [showKey]: _, ...rest } = this.listed;
    const keys = Object.keys(rest);
    const kept = keys.length >= MAX_LISTED ? Object.fromEntries(keys.slice(keys.length - MAX_LISTED + 1).map((k) => [k, rest[k]!])) : rest;
    this.listed = { ...kept, [showKey]: from };
    this.#save();
  }

  isListed(showKey: string): boolean {
    return !!this.listed[showKey];
  }

  /** May this show's episodes be asked about? */
  showAllowed(showKey: string): boolean {
    return !!this.listed[showKey] || !!this.allowed[showKey];
  }

  /** "Show Nostr comments for this show", for a show added by address. */
  setShowAllowed(showKey: string, on: boolean): void {
    const { [showKey]: _, ...rest } = this.allowed;
    this.allowed = on ? { ...rest, [showKey]: true } : rest;
    this.#save();
    if (!on) for (const [key, lookup] of this.#lookups) if (lookup.showKey === showKey && lookup.state.status === 'loading') this.#drop(key, lookup);
  }

  /**
   * The comments on an episode (reactive), for a screen that shows them; call `release` when it
   * no longer does. The first ask in a session looks them up; later asks share the answer.
   * Off, a show not allowed, the publisher's no, or nothing safe to ask: no request at all.
   */
  open(episode: Episode, show?: Show): CommentsHandle {
    if (!this.enabled) return fixed('off');
    if (episode.commentsOff) return fixed('publisher-off');
    const showKey = show?.key ?? episode.showKey;
    if (!this.showAllowed(showKey)) return fixed('show-off');
    const target = commentTarget(episode, show);
    if (!target) return fixed('unavailable');
    const key = JSON.stringify(target);
    return untrack(() => {
      let lookup = this.#lookups.get(key);
      if (lookup?.state.status === 'failed' && this.#now() - (lookup.failedAt ?? 0) >= RETRY_AFTER_MS) lookup = undefined;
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
      const comments = await fetchComments(target, {
        relays: readRelays(this.#deps.relays()),
        reader: this.#deps.reader,
        profiles: this.#profiles,
        now: Math.floor(this.#now() / 1000),
        signal,
      });
      if (signal.aborted) throw new Error('Stopped');
      lookup.state.comments = comments;
      lookup.state.status = 'ready';
    } catch {
      // Still wanted (the deadline, or no relay answered): say so quietly. Dropped: nobody is looking.
      if (this.#lookups.get(key) === lookup) {
        lookup.failedAt = this.#now();
        lookup.state.status = 'failed';
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
