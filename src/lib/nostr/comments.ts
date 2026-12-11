/**
 * Reading what other people said on Nostr about a piece of external content (a podcast episode),
 * read-only: nothing is signed or posted here, and no key is involved.
 *
 * What counts as a comment (see the NIPs):
 * - NIP-22 comments (kind 1111) whose root `I` is the episode's NIP-73 id
 *   (`podcast:item:guid:<episode guid>`), and that also carry the show's (`podcast:guid:<guid>`).
 * - kind 1 notes carrying both as `i` tags (how podcast apps post boosts and shares).
 * - Replies to a root note the publisher named (podcast:socialInteract, protocol "nostr"):
 *   kind 1 replying to it the NIP-10 way, or kind 1111 whose root `E` is it.
 * An episode guid alone is never enough: feeds reuse them, UUIDs included.
 *
 * Everything from a relay is untrusted. Budgets are kept while it arrives (events per
 * subscription, characters in all, size of one message), then every event is checked in small
 * batches: it must carry one of the ids asked for, name no other show, not be from the future,
 * and be signed. Its text is cut down to short plain text. Pictures must be https.
 */
import { nip19 } from 'nostr-tools';
import type { Filter } from 'nostr-tools/filter';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { accountPicture } from './picture.ts';
import type { BeforeSend } from './key-guard.ts';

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
/** How long the relays get to answer each question (connecting included). */
export const QUERY_WAIT_MS = 4000;
/** Events taken from one relay for one question; then it is closed. */
export const MAX_EVENTS_PER_RELAY = 200;
/** Characters taken from all relays for one question; then they are all closed. */
export const MAX_RECEIVED_CHARS = 2_000_000;
/** One relay message longer than this is not even parsed. */
export const MAX_MESSAGE_CHARS = 64_000;
/** Messages of any kind taken from one relay for one question, beyond its events. */
const SPARE_MESSAGES = 20;
/** What a message costs at least, empty or not. */
const MESSAGE_COST = 64;
/** Events checked at a time before the page gets a turn. */
const BATCH = 10;
/** An event dated further ahead than this is someone's clock, or a trick: left out. */
export const FUTURE_SLACK_S = 5 * 60;

export interface CommentTarget {
  /** The episode's NIP-73 ids (podcast:item:guid:…): a comment must carry one, with the show's. */
  ids: string[];
  /**
   * The show's ids (podcast:guid:…, lower case): a comment on the episode must carry one, and one
   * that names any other show is left out, whatever else it names.
   */
  showIds: string[];
  /** Hex id of the publisher's root note (podcast:socialInteract): its replies count too. */
  rootId?: string;
  /**
   * For a root-only target (no ids to ask about): the episode's own item ids, used only to
   * tell a reply about this episode from one about another. Never sent to a relay.
   */
  localIds?: string[];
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

export interface QueryOptions {
  maxWaitMs: number;
  /** Abort: every connection is closed at once and the query rejects. */
  signal?: AbortSignal;
  maxEventsPerRelay?: number;
  maxChars?: number;
  /** The longest message read (MAX_MESSAGE_CHARS unless said): a follow list is longer than a comment. */
  maxMessageChars?: number;
}

/**
 * Reads events from relays. Each query owns its connections and closes them when it ends, so
 * one lookup never cuts another short. Tests use a fake; nothing in tests reaches a relay.
 */
export interface QueryResult {
  /** Event-shaped objects the relays sent (not yet checked). */
  events: Event[];
  /** At least one relay finished the question (its EOSE, or its event budget). */
  complete: boolean;
  /**
   * The authors that were in the question as sent on a relay that finished it (a guard may have
   * taken some out). Unset: every author asked for, as far as this reader knows.
   */
  answeredAuthors?: Set<string>;
}

export interface RelayReader {
  /**
   * What the relays sent. If none of them finished (CLOSED, AUTH, NOTICE, silence until the wait
   * was over), `complete` is false: what did come may still be shown, but not as the final word.
   * Rejects if no relay could be reached, and on abort.
   */
  query(relays: string[], filters: Filter[], options: QueryOptions): Promise<QueryResult>;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/** An object with an event's fields, of the right types (nothing checked beyond that). */
export function eventShaped(e: unknown): e is Event {
  const v = e as Event;
  return !!v && typeof v === 'object' && typeof v.id === 'string' && HEX64.test(v.id) && typeof v.pubkey === 'string' && HEX64.test(v.pubkey)
    && typeof v.sig === 'string' && HEX128.test(v.sig) && Number.isSafeInteger(v.kind) && Number.isSafeInteger(v.created_at)
    && typeof v.content === 'string' && Array.isArray(v.tags) && v.tags.length <= 2000
    && v.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'));
}

export const abortError = (signal?: AbortSignal): Error => (signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * The real one: plain WebSockets, one REQ per relay, no AUTH and no reconnecting. Budgets are
 * kept as messages arrive, whatever they hold: a relay is closed after its EOSE, after
 * MAX_EVENTS_PER_RELAY events or a few more messages of any kind, or on a binary message; all of
 * them after MAX_RECEIVED_CHARS (every message costing at least MESSAGE_COST). A message over
 * MAX_MESSAGE_CHARS is dropped unparsed. It is complete only if some relay finished: CLOSED,
 * AUTH, NOTICE or silence until the wait is over never means "no comments".
 */
export class SocketReader implements RelayReader {
  #WS: typeof WebSocket | undefined;
  #beforeSend: BeforeSend | undefined;

  /**
   * `WS`: for tests; the page's own WebSocket otherwise (looked up when asked). `beforeSend`:
   * asked as each socket is opened and again as its REQ is sent, what may go to that relay
   * (null: nothing, and the socket is closed).
   */
  constructor(WS?: typeof WebSocket, beforeSend?: BeforeSend) {
    this.#WS = WS;
    this.#beforeSend = beforeSend;
  }

  query(relays: string[], filters: Filter[], { maxWaitMs, signal, maxEventsPerRelay = MAX_EVENTS_PER_RELAY, maxChars = MAX_RECEIVED_CHARS, maxMessageChars = MAX_MESSAGE_CHARS }: QueryOptions): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
      if (signal?.aborted) { reject(abortError(signal)); return; }
      const WS = this.#WS ?? globalThis.WebSocket;
      const events: Event[] = [];
      const answeredAuthors = new Set<string>();
      const sockets: WebSocket[] = [];
      const sub = `c${Math.random().toString(36).slice(2, 10)}`;
      let chars = 0, opened = 0, finished = 0, pending = relays.length, settled = false;
      const shut = (ws: WebSocket) => {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify(['CLOSE', sub]));
          ws.close();
        } catch { /* already closed */ }
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        for (const ws of sockets) shut(ws);
        if (error) reject(error);
        else if (!opened) reject(new Error('No relay answered'));
        // Which authors were really asked about: told only when a guard may have taken some out.
        else resolve(this.#beforeSend ? { events, complete: finished > 0, answeredAuthors } : { events, complete: finished > 0 });
      };
      const onAbort = () => finish(abortError(signal));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(), maxWaitMs);
      const relayDone = () => { if (--pending <= 0) finish(); };
      for (const url of relays) {
        if (this.#beforeSend && !this.#beforeSend(url, filters)) { relayDone(); continue; }
        let ws: WebSocket;
        try { ws = new WS(url); } catch { relayDone(); continue; }
        sockets.push(ws);
        let count = 0, messages = 0, ended = false;
        let sent: Filter[] = [];
        // This relay finished the question as it was sent to it.
        const done = () => { finished++; for (const f of sent) for (const a of f.authors ?? []) answeredAuthors.add(a); };
        const maxMessages = maxEventsPerRelay + SPARE_MESSAGES;
        const end = () => { if (ended) return; ended = true; shut(ws); relayDone(); };
        ws.onopen = () => {
          opened++;
          // Asked again now, as it is sent: who is signed in may have changed since.
          const sending = this.#beforeSend ? this.#beforeSend(url, filters) : filters;
          if (!sending) { end(); return; }
          sent = sending;
          try { ws.send(JSON.stringify(['REQ', sub, ...sending])); } catch { end(); }
        };
        ws.onerror = end;
        ws.onclose = end;
        ws.onmessage = (m: MessageEvent) => {
          if (ended || settled) return;
          if (typeof m.data !== 'string') { end(); return; } // relays speak text: not one to read
          chars += Math.max(MESSAGE_COST, m.data.length);
          if (chars > maxChars) { finish(); return; }
          if (++messages > maxMessages) { end(); return; }
          if (m.data.length > maxMessageChars) return;
          let msg: unknown;
          try { msg = JSON.parse(m.data); } catch { return; }
          if (!Array.isArray(msg) || msg[1] !== sub) return;
          if (msg[0] === 'EVENT') {
            if (eventShaped(msg[2])) events.push(msg[2]);
            if (++count >= maxEventsPerRelay) { done(); end(); }
          } else if (msg[0] === 'EOSE') { done(); end(); }
          else if (msg[0] === 'CLOSED') end();
        };
      }
      if (!relays.length) finish();
    });
  }
}

// --- What a comment must be ---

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
 * Does it reply to the root note? kind 1111: its root (uppercase E) is the note. kind 1 (NIP-10):
 * an `e` tag marked root or reply; with no markers, the deprecated positional form (the first is
 * the root, the last the note replied to). An `e` marked mention is only a mention.
 */
export function repliesTo(event: Event, rootId: string): boolean {
  if (event.kind === 1111) return values(event, 'E').includes(rootId);
  const es = event.tags.filter((t) => t[0] === 'e' && typeof t[1] === 'string');
  const marked = es.some((t) => t[3] === 'root' || t[3] === 'reply' || t[3] === 'mention');
  if (marked) return es.some((t) => (t[3] === 'root' || t[3] === 'reply') && t[1] === rootId);
  return es.length > 0 && (es[0]![1] === rootId || es[es.length - 1]![1] === rootId);
}

const ITEM = 'podcast:item:guid:', SHOW = 'podcast:guid:';
const UUID_ID = /^podcast:item:guid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** An item id to compare: a UUID guid in lower case (the same id either way), any other exactly. */
const sameItem = (v: string): string => (UUID_ID.test(v) ? v.toLowerCase() : v);

/**
 * Do its tags make it a comment on the target? (The signature is checked separately.) kind 1 or
 * 1111, not from the future, naming no other show, and either:
 * - about this episode of this show: kind 1 with both ids as `i` tags; kind 1111 whose root `I`
 *   is the episode (any other episode as root or parent rules it out) and that names the show;
 * - or a reply to the root note (repliesTo).
 */
export function matchesTarget(event: Event, target: CommentTarget, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (event.kind !== 1 && event.kind !== 1111) return false;
  if (!Number.isSafeInteger(event.created_at) || event.created_at > nowSeconds + FUTURE_SLACK_S) return false;
  if (typeof event.content !== 'string' || !Array.isArray(event.tags)) return false;
  const roots = event.kind === 1111 ? values(event, 'I') : [];
  const parents = values(event, 'i');
  const external = [...roots, ...parents];
  const ids = new Set(target.ids), ours = new Set(target.showIds);
  const shows = external.filter((v) => v.toLowerCase().startsWith(SHOW)).map((v) => v.toLowerCase());
  // With no show id (a root-only target) a show named can't be told apart: only root replies count.
  if (ours.size && shows.some((v) => !ours.has(v))) return false;
  // Naming another episode rules out a kind 1111, and any reply to the root (a root reused across
  // episodes). With no episode id known at all, the root check alone decides.
  const known = new Set([...(ids.size ? ids : target.localIds ?? [])].map(sameItem));
  const otherEpisode = known.size > 0 && external.some((v) => v.startsWith(ITEM) && !known.has(sameItem(v)));
  if (event.kind === 1111 && otherEpisode) return false;
  const episode = (event.kind === 1111 ? roots : parents).some((v) => ids.has(v));
  if (episode && ours.size > 0 && shows.length > 0) return true;
  return !!target.rootId && !otherEpisode && repliesTo(event, target.rootId);
}

/** matchesTarget, and signed. */
export function isCommentOn(event: Event, target: CommentTarget, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  return eventShaped(event) && matchesTarget(event, target, nowSeconds) && signedEvent(event);
}

// --- Plain, short text ---

/** Invisible characters that reorder or hide text (bidi controls and the like). */
const HIDDEN = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;
/** Control characters other than line breaks and tabs. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
/** nostr:npub1…, nostr:nevent1… and so on: long codes, shortened. */
const NOSTR_REF = /nostr:((?:npub|nprofile|note|nevent|naddr)1)([02-9ac-hj-np-z]{6,})/gi;

/**
 * The characters plainComment keeps: line breaks made \n, tabs spaces, control and hidden
 * characters taken out. Anything that judges a comment's words (Home's "only links") reads this,
 * so it judges what is shown.
 */
export function cleanCharacters(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROL, '').replace(HIDDEN, '');
}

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
  let text = cleanCharacters(content.slice(0, max * 4))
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

/** A public https picture address (accountPicture: the header's rule), or ''. */
export function safePicture(picture: unknown): string {
  if (typeof picture !== 'string' || picture.length > MAX_PICTURE) return '';
  return accountPicture(picture);
}

// --- Boost amounts ---

const BOOST_WORDS = /\b(?:boost(?:ed|ing|s)?|boostagram|zap(?:ped|s)?|stream(?:ed|ing)?|sent|tipped)\b|⚡/i;
// One whitespace run before "k", one after it (never two runs back to back): linear on any text.
const SATS = /(?<![\w.,])(\d{1,3}(?:[,\u00A0\u202F]\d{3})+|\d+(?:\.\d+)?)\s*(?:(k)\s*)?sats?\b/i;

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
  /** Abort: connections close at once, no further question is asked, and it rejects. */
  signal?: AbortSignal;
  /**
   * Where authors' profiles (kind 0) are asked for, read when that question is put (not when the
   * comments were): `relays` unless said (Fountain's is only for comments).
   */
  profileRelays?: () => string[];
  /** The signed-in account as it is when the profile question is put, shown as the TV knows it: its key is never in that question. */
  own?: () => Own | null;
}

/** The signed-in account: its key, and its name and picture as the TV knows them. */
export type Own = { pubkey: string; author: Author };

/** Let the page draw and take key presses between batches of checks. */
const yieldToPage = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export interface FetchResult {
  comments: Comment[];
  /** Some relay finished: this is the answer. False: only what came before the wait was over. */
  complete: boolean;
}

/**
 * The comments on a target, newest first, at most MAX_COMMENTS, with their authors' names and
 * pictures where they can be found. If no relay finished, the checked comments that did come
 * are returned as incomplete; with none, it rejects (a failure, never "no comments"). Rejects
 * too if no relay could be reached, and on abort.
 */
export async function fetchComments(target: CommentTarget, { relays, reader, profiles = new Map(), now = Math.floor(Date.now() / 1000), maxWaitMs = QUERY_WAIT_MS, signal, profileRelays, own }: FetchOptions): Promise<FetchResult> {
  const filters = commentFilters(target);
  if (!filters.length || !relays.length) return { comments: [], complete: true };
  throwIfAborted(signal);
  const { events: received, complete } = await reader.query(relays, filters, { maxWaitMs, signal });
  throwIfAborted(signal);
  // Cheap checks first, on a capped set; then the newest are signature-checked a few at a time.
  // An id counts as seen only once a copy of it has passed: a bad copy first can't hide the real one.
  const candidates = received.slice(0, MAX_EVENTS_PER_RELAY * relays.length)
    .filter((event) => eventShaped(event) && matchesTarget(event, target, now))
    .sort((a, b) => b.created_at - a.created_at);
  const accepted = new Set<string>();
  const comments: Comment[] = [];
  for (let i = 0; i < candidates.length && comments.length < MAX_COMMENTS; i += BATCH) {
    if (i) await yieldToPage();
    throwIfAborted(signal);
    for (const event of candidates.slice(i, i + BATCH)) {
      if (comments.length >= MAX_COMMENTS) break;
      if (accepted.has(event.id) || !signedEvent(event)) continue;
      accepted.add(event.id);
      const comment = toComment(event);
      if (comment) comments.push(comment);
    }
  }
  throwIfAborted(signal);
  if (!complete && !comments.length) throw new Error('No relay finished');
  await addAuthors(comments, { relays: profileRelays?.() ?? relays, reader, profiles, maxWaitMs, now, signal, own: own?.() ?? null });
  return { comments, complete };
}

/**
 * Fill in names and pictures from kind 0 profiles, asking only for the ones not known yet. Also
 * for anything else that names a person the same way (Home's rows from Nostr).
 */
export async function addAuthors(comments: { pubkey: string; author: Author }[], { relays, reader, profiles, maxWaitMs, now, signal, own }: Required<Pick<FetchOptions, 'relays' | 'reader' | 'profiles' | 'maxWaitMs' | 'now'>> & { signal?: AbortSignal; own?: Own | null }): Promise<void> {
  // The signed-in account's own comments: as the TV knows them, never asked about here.
  for (const c of comments) if (own && c.pubkey === own.pubkey) c.author = { ...own.author };
  const wanted = [...new Set(comments.map((c) => c.pubkey))].filter((p) => HEX64.test(p) && !profiles.has(p) && p !== own?.pubkey);
  if (wanted.length) {
    throwIfAborted(signal);
    let events: Event[] = [], answered = true;
    let askedOf: Set<string> | undefined;
    try {
      const result = await reader.query(relays, [{ kinds: [0], authors: wanted, limit: wanted.length * 2 }], { maxWaitMs, signal, maxEventsPerRelay: wanted.length * 2, maxChars: MAX_RECEIVED_CHARS / 4 });
      events = result.events;
      answered = result.complete;
      askedOf = result.answeredAuthors;
    } catch (e) {
      if (signal?.aborted) throw e;
      answered = false; // names can wait: the comments are still worth showing
    }
    const want = new Set(wanted);
    const newest = new Map<string, Event>();
    const candidates = events.slice(0, MAX_EVENTS_PER_RELAY).filter((e) => eventShaped(e) && e.kind === 0 && want.has(e.pubkey) && e.created_at <= now + FUTURE_SLACK_S)
      .sort((a, b) => b.created_at - a.created_at);
    for (let i = 0; i < candidates.length; i += BATCH) {
      await yieldToPage();
      throwIfAborted(signal);
      for (const e of candidates.slice(i, i + BATCH)) if (!newest.has(e.pubkey) && signedEvent(e)) newest.set(e.pubkey, e);
    }
    // Kept for the session (a profile, or none) only for an author a finished relay was asked
    // about: a partial answer may lack a newer profile, and a guard may have kept someone out of
    // the question. Anything else found is used this time only, and asked for again next time.
    const found = new Map(wanted.map((pubkey) => [pubkey, newest.has(pubkey) ? parseProfile(newest.get(pubkey)!) : null]));
    const settled = (pubkey: string) => answered && (!askedOf || askedOf.has(pubkey));
    for (const [pubkey, profile] of found) if (settled(pubkey)) profiles.set(pubkey, profile);
    for (const c of comments) {
      const known = found.get(c.pubkey);
      if (known && !settled(c.pubkey)) c.author = { name: known.name || c.author.name, picture: known.picture };
    }
  }
  for (const c of comments) {
    if (own && c.pubkey === own.pubkey) continue;
    const known = profiles.get(c.pubkey);
    if (known) c.author = { name: known.name || c.author.name, picture: known.picture };
  }
}
