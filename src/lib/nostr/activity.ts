/**
 * What people are saying about podcast episodes on Nostr, for Home: read-only, from a single
 * bounded question to the relays, every event signature-checked. Kept from it: counts, ids, and
 * each episode's newest note as plain text (plainComment, as comments are shown). An episode's
 * title and artwork never come from the notes: from the library, or a directory (nostr-home).
 *
 * - Everyone: recent kind 1 and kind 1111 notes about a podcast episode (tagged
 *   k=podcast:item:guid), counted per episode and ranked by their newest note.
 * - People you follow: the same, asked only about the authors on your follow list (kind 3).
 *   Your own key is sent only to read that list; the relays are asked about the follows.
 */
import type { Event } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { eventShaped, FUTURE_SLACK_S, MAX_EVENTS_PER_RELAY, MAX_MESSAGE_CHARS, MAX_RECEIVED_CHARS, plainComment, QUERY_WAIT_MS, signedEvent, type RelayReader } from './comments.ts';

/** Episodes kept for a row. */
export const MAX_ACTIVITY = 12;
/** Notes asked for (per filter, per relay). */
export const ACTIVITY_LIMIT = 150;
/** Follows asked about, at most (the newest on the list are kept; relays refuse very long filters). */
export const MAX_FOLLOWS = 500;
/** A follow list is longer than a note: up to about 2,000 people (the most tags an event may have here). */
export const MAX_FOLLOW_LIST_CHARS = 256_000;
/** Notes from further back than this are not "now". */
export const ACTIVITY_WINDOW_S = 14 * 24 * 60 * 60;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const ITEM = 'podcast:item:guid:', SHOW = 'podcast:guid:';
const MAX_ITEM_GUID = 2048;

export interface Activity {
  /** The show's podcast:guid (lower case) and the episode's guid, as the notes tag them. */
  showGuid: string;
  itemGuid: string;
  /** Notes about it (each counted once). */
  count: number;
  /** Its newest note's time (seconds). */
  latest: number;
  /** Who wrote them, newest first, each once. */
  people: string[];
  /** The newest note that says something, as plain text (none: no note had words). */
  note?: ActivityNote;
}

export interface ActivityNote {
  pubkey: string;
  /** plainComment: no markup, no hidden characters, at most a few lines. */
  text: string;
  /** Seconds. */
  at: number;
}

interface ReadOptions { relays: string[]; reader: RelayReader; now?: number; signal?: AbortSignal; maxWaitMs?: number }

/** The filters for notes about podcast episodes (kind 1111 names the root kind as K, kind 1 as k), by these authors if given. */
export function activityFilters(authors?: string[], limit = ACTIVITY_LIMIT, since?: number): Filter[] {
  const by = authors ? { authors } : {};
  const after = since ? { since } : {};
  return [{ kinds: [1, 1111], '#k': ['podcast:item:guid'], limit, ...by, ...after }, { kinds: [1111], '#K': ['podcast:item:guid'], limit, ...by, ...after }];
}

/**
 * Is it a note about a podcast episode, as asked for: kind 1 tagged k=podcast:item:guid, or
 * kind 1111 with k or K so (a relay may send anything: it is checked here, not trusted).
 */
export function podcastNote(event: Pick<Event, 'kind' | 'tags'>): boolean {
  const tagged = (name: string) => event.tags.some((t) => t[0] === name && t[1] === 'podcast:item:guid');
  return event.kind === 1 ? tagged('k') : event.kind === 1111 && (tagged('k') || tagged('K'));
}

/** Let the page draw and take key presses between batches of signature checks. */
const yieldToPage = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const BATCH = 10;

/** The one episode (and its show) a note is about, or null if it names none, or several. */
export function aboutEpisode(event: Pick<Event, 'tags'>): { showGuid: string; itemGuid: string } | null {
  const items = new Set<string>(), shows = new Set<string>();
  for (const [name, value] of event.tags) {
    if ((name !== 'i' && name !== 'I') || !value) continue;
    if (value.startsWith(ITEM)) items.add(value.slice(ITEM.length).trim());
    else if (value.startsWith(SHOW)) shows.add(value.slice(SHOW.length).toLowerCase());
  }
  const [itemGuid] = items, [showGuid] = shows;
  if (items.size !== 1 || shows.size !== 1 || !itemGuid || !showGuid) return null;
  if (!UUID.test(showGuid) || itemGuid.length > MAX_ITEM_GUID || /\p{Cc}/u.test(itemGuid)) return null;
  return { showGuid, itemGuid };
}

/** A link as the card shows it: a web address, a nostr: reference, or one plainComment shortened ("npub1abcdef…"). */
const LINK_START = /^(?:https?:\/\/|nostr:|(?:npub|nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]{6}…$)/i;
const LINK_STARTS = ['https://', 'http://', 'nostr:'];
/**
 * Characters that show nothing: every default-ignorable code point (zero-width space and joiners,
 * variation selectors U+FE00 to U+FE0F and U+E0100 to U+E01EF, fillers, ...) and every format character.
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

/**
 * A note with nothing to read on a card: no words at all (a lone variation selector, say), or
 * only links (web addresses, nostr: references). Judged on exactly the text the card shows
 * (plainComment: its cleaning, and its cut-offs, so words past them don't count), with invisible
 * characters taken out, split on whitespace: every word must start as a link does. A last word
 * cut short ("htt…") counts as a link if a link could start that way. One pass over the text:
 * no pattern that can backtrack on what a relay sends.
 */
export function nothingToRead(content: string): boolean {
  const words = plainComment(content).replace(INVISIBLE, '').split(/\s+/u).filter(Boolean);
  return words.every((w, i) => LINK_START.test(w)
    || (i === words.length - 1 && w.endsWith('…') && LINK_STARTS.some((start) => start.startsWith(w.slice(0, -1).toLowerCase()))));
}

/**
 * Episodes people wrote about lately, newest activity first, at most MAX_ACTIVITY. `authors`:
 * only notes by them (and only they are asked about). Rejects if no relay answered at all.
 * `wanted`: only episodes of these shows count (by show guid), checked before the cap and before
 * any signature check, so shows that can't be shown don't crowd out those that can.
 */
export async function fetchActivity({ relays, reader, now = Math.floor(Date.now() / 1000), signal, maxWaitMs = QUERY_WAIT_MS, authors, wanted }: ReadOptions & { authors?: string[]; wanted?: (showGuid: string) => boolean }): Promise<Activity[]> {
  if (!relays.length || (authors && !authors.length)) return [];
  const since = now - ACTIVITY_WINDOW_S;
  const { events } = await reader.query(relays, activityFilters(authors, ACTIVITY_LIMIT, since), { maxWaitMs, signal, maxEventsPerRelay: ACTIVITY_LIMIT * 2, maxChars: MAX_RECEIVED_CHARS });
  const allowed = authors ? new Set(authors) : null;
  const candidates = events.slice(0, MAX_EVENTS_PER_RELAY * 2 * relays.length)
    .filter((e) => eventShaped(e) && podcastNote(e) && e.content.length <= MAX_MESSAGE_CHARS
      && e.created_at <= now + FUTURE_SLACK_S && e.created_at >= since && (!allowed || allowed.has(e.pubkey)))
    .sort((a, b) => b.created_at - a.created_at);
  const seen = new Set<string>();
  const byEpisode = new Map<string, Activity>();
  let checked = 0;
  for (const e of candidates) {
    signal?.throwIfAborted();
    if (seen.has(e.id)) continue;
    const about = aboutEpisode(e);
    if (!about || (wanted && !wanted(about.showGuid))) continue;
    const key = `${about.showGuid}\u0001${about.itemGuid}`;
    // Only episodes that could still make the row are checked: past the cap, a new one can't.
    if (!byEpisode.has(key) && byEpisode.size >= MAX_ACTIVITY) continue;
    if (++checked % BATCH === 0) { await yieldToPage(); signal?.throwIfAborted(); }
    if (!signedEvent(e)) continue;
    seen.add(e.id);
    const a = byEpisode.get(key) ?? { ...about, count: 0, latest: e.created_at, people: [] };
    a.count++;
    if (!a.people.includes(e.pubkey)) a.people.push(e.pubkey);
    if (!a.note && !nothingToRead(e.content)) a.note = { pubkey: e.pubkey, text: plainComment(e.content), at: e.created_at };
    byEpisode.set(key, a);
  }
  return [...byEpisode.values()].sort((a, b) => b.latest - a.latest);
}

/**
 * Who `pubkey` follows (their newest signed kind 3), newest-added last as the list has them;
 * at most MAX_FOLLOWS (the last ones). Only this question carries their key. [] if they have
 * none; rejects if no relay answered.
 */
export async function fetchFollows(pubkey: string, { relays, reader, now = Math.floor(Date.now() / 1000), signal, maxWaitMs = QUERY_WAIT_MS }: ReadOptions): Promise<string[]> {
  if (!relays.length) return [];
  const { events, complete } = await reader.query(relays, [{ kinds: [3], authors: [pubkey], limit: 1 }], { maxWaitMs, signal, maxEventsPerRelay: 2, maxChars: MAX_FOLLOW_LIST_CHARS * relays.length, maxMessageChars: MAX_FOLLOW_LIST_CHARS });
  const newest = events.filter((e) => eventShaped(e) && e.kind === 3 && e.pubkey === pubkey && e.created_at <= now + FUTURE_SLACK_S)
    .sort((a, b) => b.created_at - a.created_at).find((e) => signedEvent(e));
  if (!newest) { if (!complete) throw new Error('No relay finished'); return []; }
  const follows = [...new Set(newest.tags.filter((t) => t[0] === 'p' && HEX64.test(t[1] ?? '')).map((t) => t[1]!))].filter((p) => p !== pubkey);
  return follows.slice(-MAX_FOLLOWS);
}
