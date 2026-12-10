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
 * - the episode is the one item, among all the feed's items (before any display limit), whose
 *   one `guid` is the opened episode's saved guid and whose one `enclosure` `url` is its saved
 *   audio address, exactly. Both must match, so a guid the library guessed (an audio address, or
 *   one it read leniently) can't pick a different item. A saved guid that may have been cut
 *   short (as long as the library keeps) never picks one;
 * - an item, or the channel, with more than one value block pays nothing: which one is meant
 *   can't be known.
 *
 * The answer is that episode's own block (unusable if it can't be paid as written: then nothing
 * is paid), else the show's, else none.
 */
import { MAX_GUID } from './parse.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../value.ts';

export const PODCAST_NS = 'https://podcastindex.org/namespace/1.0';

export type PaymentLookup =
  | { found: true; value: ValueBlock | undefined }
  | { found: false; reason: 'not-xml' | 'not-a-feed' | 'not-found' | 'ambiguous' | 'cut-short' | 'several-blocks' };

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
  // Any item that names this guid or this audio address: exactly one, with one of each, both matching.
  const guidOf = (item: Element) => named(item, null, 'guid');
  const audioOf = (item: Element) => named(item, null, 'enclosure');
  const candidates = named(channel, null, 'item').filter((item) =>
    guidOf(item).some((g) => (g.textContent ?? '').trim() === guid) || audioOf(item).some((e) => e.getAttribute('url') === audioUrl));
  const matches = candidates.filter((item) => {
    const g = guidOf(item), e = audioOf(item);
    return g.length === 1 && e.length === 1 && (g[0]!.textContent ?? '').trim() === guid && e[0]!.getAttribute('url') === audioUrl;
  });
  if (matches.length === 0) return { found: false, reason: candidates.length ? 'ambiguous' : 'not-found' };
  if (matches.length > 1) return { found: false, reason: 'ambiguous' };
  // Both counted before either is chosen.
  const own = named(matches[0]!, PODCAST_NS, 'value');
  const show = named(channel, PODCAST_NS, 'value');
  if (own.length > 1 || show.length > 1) return { found: false, reason: 'several-blocks' };
  if (own.length === 1) return { found: true, value: readBlock(own[0]!) ?? unusableValue((own[0]!.getAttribute('method') ?? '').trim().toLowerCase().slice(0, 40) || 'unknown') };
  return { found: true, value: show.length ? readBlock(show[0]!) ?? undefined : undefined };
}
