/**
 * Reading what other people said on Nostr about a piece of external content (a podcast episode),
 * read-only: nothing is signed or posted here, and no key is involved.
 *
 * What counts as a comment (see the NIPs):
 * - NIP-22 comments (kind 1111) whose root `I` or parent `i` tag is one of the content's NIP-73
 *   ids, such as `podcast:item:guid:<episode guid>`.
 * - kind 1 notes carrying such an `i` tag (how podcast apps post boosts and shares).
 * - Replies to a root note the publisher named (podcast:socialInteract, protocol "nostr"):
 *   kind 1 with an `e` tag, or kind 1111 with an `E` tag, pointing at it.
 *
 * Everything from a relay is untrusted: every event is signature-checked, must really carry one
 * of the ids asked for, and its text is cut down to short plain text. Pictures must be https.
 */
import { nip19 } from 'nostr-tools';
import type { Filter } from 'nostr-tools/filter';
import { SimplePool } from 'nostr-tools/pool';
import { verifyEvent, type Event } from 'nostr-tools/pure';

/** At most this many comments are shown (the newest). */
export const MAX_COMMENTS = 50;
/** Longest comment text shown, in characters; longer ones end in "…". */
export const MAX_TEXT = 600;
/** Lines of a comment shown at most. */
export const MAX_LINES = 10;
export const MAX_NAME = 40;
const MAX_PICTURE = 1000;
/** A stated boost above this (1 BTC) is not believed: no amount is shown. */
const MAX_SATS = 100_000_000;
/** How long the relays get to answer each question. */
export const QUERY_WAIT_MS = 4000;
const CONNECT_WAIT_MS = 3000;
/** A comment dated further ahead than this is someone's clock, or a trick: left out. */
const FUTURE_SLACK_S = 15 * 60;

export interface CommentTarget {
  /** NIP-73 ids of the content itself (e.g. podcast:item:guid:…): a comment must carry one. */
  ids: string[];
  /**
   * The show's ids (podcast:guid:…). A comment that names a show, and not this one, is about
   * another show's episode with the same guid: left out.
   */
  showIds?: string[];
  /** The content's id is too short to be anyone's alone ("42"): a comment must name this show too. */
  requireShow?: boolean;
  /** Hex id of the publisher's root note (podcast:socialInteract): its replies count too. */
  rootId?: string;
}

export interface Author {
  name: string;
  /** https only; '' when there is none. */
  picture: string;
}

export interface Comment {
  id: string;
  pubkey: string;
  kind: 1 | 1111;
  /** Seconds since the epoch. */
  createdAt: number;
  /** Plain text, cut to MAX_TEXT and MAX_LINES. May be '' for a boost with no message. */
  text: string;
  /** A boost amount the event states, in sats (not checked against any payment). */
  sats?: number;
  author: Author;
}

/** Reads events from relays. Tests use a fake; nothing in tests reaches a relay. */
export interface RelayReader {
  /** Every matching event the relays send within `maxWaitMs`. Rejects if no relay could be reached. */
  query(relays: string[], filters: Filter[], maxWaitMs: number): Promise<Event[]>;
  /** Done with these relays for now: close the connections. */
  release?(relays: string[]): void;
}

/** The real one: a pool of its own (never the posting one), no auth, no reconnecting. */
export class PoolReader implements RelayReader {
  #pool = new SimplePool({ enableReconnect: false, enablePing: false });

  async query(relays: string[], filters: Filter[], maxWaitMs: number): Promise<Event[]> {
    const reached = await Promise.allSettled(relays.map((url) => this.#pool.ensureRelay(url, { connectionTimeout: Math.min(CONNECT_WAIT_MS, maxWaitMs) })));
    const open = relays.filter((_, i) => reached[i]!.status === 'fulfilled');
    if (!open.length) throw new Error('No relay answered');
    const lists = await Promise.all(filters.map((filter) => this.#pool.querySync(open, filter, { maxWait: maxWaitMs })));
    return lists.flat();
  }

  release(relays: string[]): void {
    try { this.#pool.close(relays); } catch { /* already closed */ }
  }
}

// --- What a comment must be ---

const HEX64 = /^[0-9a-f]{64}$/;

/** The hex event id in a socialInteract uri: nostr:nevent1…, note1…, a web link ending in one, or hex. */
export function rootNoteId(uri: string | undefined): string | undefined {
  if (!uri || uri.length > 1000) return undefined;
  const raw = uri.trim();
  if (HEX64.test(raw.toLowerCase())) return raw.toLowerCase();
  const code = /(?:^|[/:=])((?:note|nevent)1[02-9ac-hj-np-z]{20,})(?:[/?#]|$)/i.exec(raw)?.[1]?.toLowerCase();
  if (!code) return undefined;
  try {
    const decoded = nip19.decode(code);
    if (decoded.type === 'note') return decoded.data;
    if (decoded.type === 'nevent') return decoded.data.id;
  } catch { /* not a valid code */ }
  return undefined;
}

/** The relay filters for a target. Only the content's ids (and the root note's) are sent. */
export function commentFilters(target: CommentTarget, limit = MAX_COMMENTS): Filter[] {
  const filters: Filter[] = [];
  if (target.ids.length) {
    filters.push({ kinds: [1, 1111], '#i': target.ids, limit });
    filters.push({ kinds: [1111], '#I': target.ids, limit });
  }
  if (target.rootId) {
    filters.push({ kinds: [1], '#e': [target.rootId], limit });
    filters.push({ kinds: [1111], '#E': [target.rootId], limit });
  }
  return filters;
}

/**
 * Is the signature good? Checked on a fresh copy of the event's own fields, so no "already
 * verified" mark carried over from elsewhere is trusted.
 */
export const signedEvent = ({ id, pubkey, created_at, kind, tags, content, sig }: Event): boolean =>
  verifyEvent({ id, pubkey, created_at, kind, tags, content, sig });

const values = (event: Event, ...names: string[]): string[] => event.tags.filter((t) => names.includes(t[0]!) && typeof t[1] === 'string').map((t) => t[1]!);

/**
 * Is this event a comment on the target? Signed, kind 1 or 1111, not from the future, and it
 * really carries one of the target's ids (relays can send anything), and names no other show.
 */
export function isCommentOn(event: Event, target: CommentTarget, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (event.kind !== 1 && event.kind !== 1111) return false;
  if (typeof event.created_at !== 'number' || event.created_at > nowSeconds + FUTURE_SLACK_S) return false;
  if (typeof event.content !== 'string' || !Array.isArray(event.tags)) return false;
  const ids = new Set(target.ids);
  const external = event.kind === 1111 ? values(event, 'i', 'I') : values(event, 'i');
  const byId = external.some((v) => ids.has(v));
  const roots = event.kind === 1111 ? values(event, 'e', 'E') : values(event, 'e');
  const byRoot = !!target.rootId && roots.includes(target.rootId);
  if (!byId && !byRoot) return false;
  // A guid like "42" is used by many shows: a note that says which show it is about must say this one.
  const shows = external.filter((v) => v.startsWith('podcast:guid:'));
  if (byId && !byRoot && target.showIds?.length && shows.length && !shows.some((v) => target.showIds!.includes(v))) return false;
  if (byId && !byRoot && target.requireShow && !shows.some((v) => target.showIds?.includes(v))) return false;
  return signedEvent(event);
}

// --- Plain, short text ---

/** Invisible characters that reorder or hide text (bidi controls and the like). */
const HIDDEN = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;
/** Control characters other than line breaks and tabs. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
/** nostr:npub1…, nostr:nevent1… and so on: long codes, shortened. */
const NOSTR_REF = /nostr:((?:npub|nprofile|note|nevent|naddr)1)([02-9ac-hj-np-z]{6,})/gi;

const shorten = (s: string, max: number): string => {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : s;
};

/**
 * A comment's text as plain, short text: no control or hidden characters, nostr: codes
 * shortened, at most MAX_LINES lines and MAX_TEXT characters. It is only ever shown as text
 * (never as HTML), so a link in it is just words.
 */
export function plainComment(content: string, max = MAX_TEXT, maxLines = MAX_LINES): string {
  let text = content.slice(0, max * 4)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(CONTROL, '')
    .replace(HIDDEN, '')
    .replace(NOSTR_REF, (_, prefix: string, rest: string) => `${prefix}${rest.slice(0, 6)}…`)
    .replace(/[ \u00A0]{3,}/g, '  ')
    .replace(/\n[ \t]+\n/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const lines = text.split('\n');
  if (lines.length > maxLines) text = `${lines.slice(0, maxLines).join('\n').trimEnd()}…`;
  return shorten(text, max);
}

/** A name on one line: plain, short. */
export function plainName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return shorten(name.slice(0, 400).replace(CONTROL, ' ').replace(HIDDEN, '').replace(/\s+/g, ' ').trim(), MAX_NAME);
}

/** An https picture address, or ''. */
export function safePicture(picture: unknown): string {
  if (typeof picture !== 'string' || picture.length > MAX_PICTURE) return '';
  try {
    const url = new URL(picture.trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

// --- Boost amounts ---

const BOOST_WORDS = /\b(?:boost(?:ed|ing|s)?|boostagram|zap(?:ped|s)?|stream(?:ed|ing)?|sent|tipped)\b|⚡/i;
const SATS = /(?<![\w.,])(\d{1,3}(?:[,\u00A0\u202F]\d{3})+|\d+(?:\.\d+)?)\s*(k)?\s*sats?\b/i;

/**
 * A boost amount the event states, in sats: an `amount` tag (millisats, as in NIP-57), else
 * "… 1,000 sats" in a note that says it is a boost (or is tagged boostagram). Only what the event
 * says: it is not checked against a payment. Nothing believable: undefined.
 */
export function statedSats(event: Pick<Event, 'content' | 'tags'>): number | undefined {
  const tag = event.tags.find((t) => t[0] === 'amount')?.[1];
  if (tag && /^\d{1,18}$/.test(tag)) {
    const sats = Math.floor(Number(tag) / 1000);
    return sats >= 1 && sats <= MAX_SATS ? sats : undefined;
  }
  const content = event.content.slice(0, 2000);
  const tagged = event.tags.some((t) => t[0] === 't' && /^boost(agram)?s?$/i.test(t[1] ?? ''));
  if (!tagged && !BOOST_WORDS.test(content)) return undefined;
  const m = SATS.exec(content);
  if (!m) return undefined;
  const sats = Math.round(Number(m[1]!.replace(/[,\u00A0\u202F]/g, '')) * (m[2] ? 1000 : 1));
  return Number.isFinite(sats) && sats >= 1 && sats <= MAX_SATS ? sats : undefined;
}

// --- Authors ---

export const shortKey = (pubkey: string): string => {
  try {
    const npub = nip19.npubEncode(pubkey);
    return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
  } catch {
    return 'Someone';
  }
};

/** Name and picture from a kind 0 event's content; null if it isn't a usable profile. */
export function parseProfile(event: Event): Author | null {
  if (event.kind !== 0 || typeof event.content !== 'string' || event.content.length > 100_000) return null;
  try {
    const raw = JSON.parse(event.content) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    return { name: plainName(raw.display_name) || plainName(raw.displayName) || plainName(raw.name), picture: safePicture(raw.picture) };
  } catch {
    return null;
  }
}

/** A comment from an event that is already known to be one (isCommentOn). Null if it says nothing. */
export function toComment(event: Event): Comment | null {
  const text = plainComment(event.content);
  const sats = statedSats(event);
  if (!text && !sats) return null;
  const comment: Comment = { id: event.id, pubkey: event.pubkey, kind: event.kind as 1 | 1111, createdAt: event.created_at, text, author: { name: shortKey(event.pubkey), picture: '' } };
  if (sats) comment.sats = sats;
  return comment;
}

export interface FetchOptions {
  relays: string[];
  reader: RelayReader;
  /** Known authors (kind 0), kept across episodes; null: looked for and not found. */
  profiles?: Map<string, Author | null>;
  now?: number;
  maxWaitMs?: number;
}

/**
 * The comments on a target, newest first, at most MAX_COMMENTS, with their authors' names and
 * pictures where they can be found. Rejects only if no relay could be reached.
 */
export async function fetchComments(target: CommentTarget, { relays, reader, profiles = new Map(), now = Math.floor(Date.now() / 1000), maxWaitMs = QUERY_WAIT_MS }: FetchOptions): Promise<Comment[]> {
  const filters = commentFilters(target);
  if (!filters.length || !relays.length) return [];
  try {
    return await commentsFrom(await reader.query(relays, filters, maxWaitMs), target, { relays, reader, profiles, now, maxWaitMs });
  } finally {
    reader.release?.(relays);
  }
}

async function commentsFrom(events: Event[], target: CommentTarget, { relays, reader, profiles, now, maxWaitMs }: Required<FetchOptions>): Promise<Comment[]> {
  const seen = new Set<string>();
  const comments: Comment[] = [];
  for (const event of events.sort((a, b) => b.created_at - a.created_at)) {
    if (comments.length >= MAX_COMMENTS) break;
    if (!event || typeof event.id !== 'string' || seen.has(event.id)) continue;
    seen.add(event.id);
    if (!isCommentOn(event, target, now)) continue;
    const comment = toComment(event);
    if (comment) comments.push(comment);
  }
  await addAuthors(comments, { relays, reader, profiles, maxWaitMs });
  return comments;
}

/** Fill in names and pictures from kind 0 profiles, asking only for the ones not known yet. */
async function addAuthors(comments: Comment[], { relays, reader, profiles, maxWaitMs }: Required<Pick<FetchOptions, 'relays' | 'reader' | 'profiles' | 'maxWaitMs'>>): Promise<void> {
  const wanted = [...new Set(comments.map((c) => c.pubkey))].filter((p) => HEX64.test(p) && !profiles.has(p));
  if (wanted.length) {
    try {
      const events = await reader.query(relays, [{ kinds: [0], authors: wanted, limit: wanted.length * 2 }], maxWaitMs);
      const newest = new Map<string, Event>();
      for (const e of events) {
        if (e?.kind !== 0 || !wanted.includes(e.pubkey) || (newest.get(e.pubkey)?.created_at ?? -1) >= e.created_at) continue;
        if (signedEvent(e)) newest.set(e.pubkey, e);
      }
      for (const pubkey of wanted) profiles.set(pubkey, newest.has(pubkey) ? parseProfile(newest.get(pubkey)!) : null);
    } catch { /* names can wait: the comments are still worth showing */ }
  }
  for (const c of comments) {
    const known = profiles.get(c.pubkey);
    if (known) c.author = { name: known.name || c.author.name, picture: known.picture };
  }
}
