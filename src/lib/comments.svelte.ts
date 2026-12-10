/**
 * Comments on the open episode, from Nostr (read-only): the "Show comments from Nostr" setting,
 * what is asked for (the episode's own public ids, nothing about the listener), and a cache per
 * episode for the session. With the setting off nothing at all is asked of any relay.
 */
import { untrack } from 'svelte';
import { fetchComments, rootNoteId, type Author, type Comment, type CommentTarget, type RelayReader } from './nostr/comments.ts';
import { publicGuid, publicShowGuid } from './public-links.ts';
import type { Episode, Show } from './types.ts';

/** Used only when no relays are set (NOSTR_RELAYS): two well-known public ones. */
export const FALLBACK_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol'];
const MAX_RELAYS = 6;
/** The whole lookup (comments, then names) gives up after this. */
export const COMMENTS_DEADLINE_MS = 12_000;
/** A failed lookup is tried again when the episode is opened after this long. */
const RETRY_AFTER_MS = 60_000;
/** Ids shorter than this ("42", "ep-7") are shared by many shows. */
const SHORT_GUID = 8;
const KEY = 'sofa-podcasts:comments';

export type CommentsStatus = 'off' | 'unavailable' | 'loading' | 'ready' | 'failed';

export interface CommentsState {
  status: CommentsStatus;
  comments: Comment[];
}

/** The relays to read from: the app's wss ones, else a couple of well-known public relays. */
export function readRelays(configured: readonly string[]): string[] {
  const wss = configured.filter((r) => { try { return new URL(r).protocol === 'wss:'; } catch { return false; } });
  const list = [...new Set(wss)].slice(0, MAX_RELAYS);
  return list.length ? list : [...FALLBACK_RELAYS];
}

/**
 * What to ask the relays about this episode: its NIP-73 id (only if the guid may be said in
 * public), the show's id to rule out other shows' episodes, and its socialInteract root note.
 * Null when there is nothing safe to ask.
 */
export function commentTarget(episode: Episode, show?: Show): CommentTarget | null {
  const guid = publicGuid(episode, show);
  const showGuid = publicShowGuid(episode, show);
  const rootId = rootNoteId(episode.nostrThread);
  const target: CommentTarget = { ids: [] };
  if (showGuid) target.showIds = [...new Set([showGuid, showGuid.toLowerCase()])].map((g) => `podcast:guid:${g}`);
  const short = !!guid && guid.length < SHORT_GUID;
  if (guid && (!short || showGuid)) {
    target.ids = [...new Set([guid, guid.toLowerCase()])].map((g) => `podcast:item:guid:${g}`);
    if (short) target.requireShow = true;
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

const OFF: CommentsState = Object.freeze({ status: 'off', comments: [] }) as CommentsState;
const UNAVAILABLE: CommentsState = Object.freeze({ status: 'unavailable', comments: [] }) as CommentsState;

export class Comments {
  /** "Show comments from Nostr". On unless switched off. */
  enabled = $state(true);
  #deps: CommentsDeps;
  #cache = new Map<string, CommentsState>();
  #failedAt = new Map<string, number>();
  #profiles = new Map<string, Author | null>();

  constructor(deps: CommentsDeps) {
    this.#deps = deps;
    try { this.enabled = (JSON.parse(deps.storage?.getItem(KEY) ?? 'null') as { show?: unknown } | null)?.show !== false; } catch { this.enabled = true; }
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    try { this.#deps.storage?.setItem(KEY, JSON.stringify({ show: on })); } catch { /* kept for this session */ }
  }

  /**
   * The comments on an episode (reactive). The first ask in a session looks them up; later
   * asks get the same answer. Off, or nothing safe to ask: no request is made.
   */
  for(episode: Episode, show?: Show): CommentsState {
    if (!this.enabled) return OFF;
    const target = commentTarget(episode, show);
    if (!target) return UNAVAILABLE;
    const key = JSON.stringify(target);
    return untrack(() => {
      const now = (this.#deps.now ?? Date.now)();
      const cached = this.#cache.get(key);
      if (cached && !(cached.status === 'failed' && now - (this.#failedAt.get(key) ?? 0) >= RETRY_AFTER_MS)) return cached;
      const state = $state<CommentsState>({ status: 'loading', comments: [] });
      this.#cache.set(key, state);
      void this.#load(key, target, state);
      return state;
    });
  }

  async #load(key: string, target: CommentTarget, state: CommentsState): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Took too long')), this.#deps.deadlineMs ?? COMMENTS_DEADLINE_MS); });
      const comments = await Promise.race([
        fetchComments(target, { relays: readRelays(this.#deps.relays()), reader: this.#deps.reader, profiles: this.#profiles }),
        deadline,
      ]);
      state.comments = comments;
      state.status = 'ready';
    } catch {
      this.#failedAt.set(key, (this.#deps.now ?? Date.now)());
      state.status = 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
}
