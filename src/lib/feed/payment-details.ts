/**
 * Who to pay for one episode, read from its feed for a boost and for nothing else. Money goes
 * where this says, so it has its own small reader and none of the library's leniency, and it
 * trusts nothing the library decided about which item is which:
 *
 * - the text is parsed exactly as received, as XML: any error, and nothing is paid (no HTML
 *   recovery, no repairs, not even leading whitespace trimmed);
 * - names are exact: an `rss` root and its one `channel`, and an item's `guid` and `enclosure`, in
 *   no namespace; a `value` and its `valueRecipient`s in the podcast namespace, exactly
 *   `https://podcastindex.org/namespace/1.0` (case counts, prefixes don't). Only direct children
 *   count: of the channel for the show, of the item for the episode. Anything else is ignored;
 * - the episode is found by its guid first: exactly one item in the whole feed (before any
 *   display limit) may have that `guid` (compared trimmed, otherwise exact, as the library saves
 *   it); none, or two or more, and nothing is paid. Only then must that item's one `enclosure`
 *   `url` be the opened episode's saved audio address, exactly. A saved guid that may have been
 *   cut short (as long as the library keeps) never picks one;
 * - an item, or the channel, with more than one value block pays nothing: which one is meant
 *   can't be known.
 *
 * The trust model: the feed's publisher decides who gets paid for their show. Recipients are
 * never taken from another feed, an ambiguous match pays nothing, and the recipient is shown
 * before anything is paid. What a publisher contradicts in their own feed (items sharing an
 * audio file, an XHTML guid beside a real one) is theirs to answer for.
 *
 * The answer is that episode's own block (unusable if it can't be paid as written: then nothing
 * is paid), else the show's, else none.
 */
import { MAX_GUID } from './parse.ts';
import type { SavedFeed } from '../types.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../value.ts';

export const PODCAST_NS = 'https://podcastindex.org/namespace/1.0';

export type PaymentLookup =
  | { found: true; value: ValueBlock | undefined; feedGuid?: string }
  | { found: false; reason: 'not-xml' | 'not-a-feed' | 'not-found' | 'ambiguous' | 'cut-short' | 'several-blocks' | 'other-feed' };

/** The opened episode, as it was saved: the two things that must both match one item. */
export interface SavedIdentity { guid: string; audioUrl: string }

/** Direct children of `el` with exactly this namespace (null: none) and local name. */
function named(el: Element, ns: string | null, local: string): Element[] {
  return Array.from(el.children).filter((c) => c.namespaceURI === ns && c.localName === local);
}

/** One podcast:value block, read exactly: its own recipients only. */
function readBlock(el: Element): ValueBlock | null {
  const a = (e: Element, n: string) => (e.getAttribute(n) ?? '').trim();
  const recipients = named(el, PODCAST_NS, 'valueRecipient').map((r) => ({
    name: a(r, 'name'),
    type: a(r, 'type').toLowerCase(),
    address: a(r, 'address'),
    split: Number(a(r, 'split')),
    fee: a(r, 'fee').toLowerCase() === 'true',
    // As written: cleanRecipient refuses an inexact or incomplete routing record.
    customKey: r.getAttribute('customKey') ?? undefined,
    customValue: r.getAttribute('customValue') ?? undefined,
  }));
  return cleanValueBlock({ type: a(el, 'type'), method: a(el, 'method'), suggested: a(el, 'suggested'), recipients, format: VALUE_FORMAT });
}

/** The opened episode (`saved`) in the feed `xml`. */
export function paymentDetails(xml: string, saved: SavedIdentity): PaymentLookup {
  const { guid, audioUrl } = saved;
  if (!guid || guid.length >= MAX_GUID) return { found: false, reason: 'cut-short' };
  if (!audioUrl) return { found: false, reason: 'not-found' };
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return { found: false, reason: 'not-xml' };
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== null || root.localName !== 'rss') return { found: false, reason: 'not-a-feed' };
  const channels = named(root, null, 'channel');
  if (channels.length !== 1) return { found: false, reason: 'not-a-feed' };
  const channel = channels[0]!;
  // The guid first: exactly one item in the feed may have it.
  const guidOf = (item: Element) => named(item, null, 'guid');
  const byGuid = named(channel, null, 'item').filter((item) => guidOf(item).some((g) => (g.textContent ?? '').trim() === guid));
  if (byGuid.length === 0) return { found: false, reason: 'not-found' };
  if (byGuid.length > 1) return { found: false, reason: 'ambiguous' };
  // Then that item: one guid, and one enclosure whose url is the opened episode's audio, exactly.
  const g = guidOf(byGuid[0]!), e = named(byGuid[0]!, null, 'enclosure');
  if (g.length !== 1 || e.length !== 1 || e[0]!.getAttribute('url') !== audioUrl) return { found: false, reason: 'ambiguous' };
  const matches = byGuid;
  // The channel's own podcast:guid: exactly one, in this namespace, directly in the channel; else none.
  const guids = named(channel, PODCAST_NS, 'guid');
  const feedGuid = guids.length === 1 ? (guids[0]!.textContent ?? '').trim() || undefined : undefined;
  const ids = feedGuid ? { feedGuid } : {};
  // Both counted before either is chosen.
  const own = named(matches[0]!, PODCAST_NS, 'value');
  const show = named(channel, PODCAST_NS, 'value');
  if (own.length > 1 || show.length > 1) return { found: false, reason: 'several-blocks' };
  if (own.length === 1) return { found: true, value: readBlock(own[0]!) ?? unusableValue((own[0]!.getAttribute('method') ?? '').trim().toLowerCase().slice(0, 40) || 'unknown'), ...ids };
  return { found: true, value: show.length ? readBlock(show[0]!) ?? undefined : undefined, ...ids };
}


/**
 * The episode's payment details, only from the same feed it was opened from. The publisher
 * decides who gets paid for their show, so recipients never come from another feed: the feed
 * read again must have been finally read from exactly the address the opened copy was (after
 * redirects), and if both have a podcast:guid, the same one. A copy saved before that address
 * was kept has none, so nothing is paid until the show is read again. `opened` is the episode's
 * own record of its feed (Episode.feed), so a copy in the queue or the player can't borrow the
 * identity of whatever the show's address leads to now.
 */
export function paymentDetailsFrom(fetched: { xml: string; finalUrl: string }, opened: SavedFeed | undefined, saved: SavedIdentity): PaymentLookup {
  if (!opened?.finalUrl || !fetched.finalUrl || fetched.finalUrl !== opened.finalUrl) return { found: false, reason: 'other-feed' };
  const found = paymentDetails(fetched.xml, saved);
  if (found.found && opened.feedGuid && found.feedGuid && found.feedGuid !== opened.feedGuid) return { found: false, reason: 'other-feed' };
  return found;
}
