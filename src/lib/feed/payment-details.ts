/**
 * Who to pay for one episode, read from its feed for a boost and for nothing else. Money goes
 * where this says, so it has its own small reader and none of the library's leniency:
 *
 * - the text is parsed exactly as received, as XML: any error, and nothing is paid (no HTML
 *   recovery, no repairs, not even leading whitespace trimmed);
 * - names are exact: an `rss` root and its `channel`, and an item's `guid`, in no namespace; a
 *   `value` and its `valueRecipient`s in the podcast namespace, exactly
 *   `https://podcastindex.org/namespace/1.0` (case counts, prefixes don't). Only direct
 *   children count: of the channel for the show, of the item for the episode. Anything else is
 *   ignored;
 * - the episode is found by its own guid only (never its audio address), whole, among all the
 *   feed's items, before any display limit: exactly one item, with exactly one guid, must match.
 *   A saved guid that may have been cut short (as long as the library keeps) never picks one;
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

/** The episode `guid` (its own guid, as the library saved it) in the feed `xml`. */
export function paymentDetails(xml: string, guid: string): PaymentLookup {
  if (!guid || guid.length >= MAX_GUID) return { found: false, reason: 'cut-short' };
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return { found: false, reason: 'not-xml' };
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== null || root.localName !== 'rss') return { found: false, reason: 'not-a-feed' };
  const channels = named(root, null, 'channel');
  if (channels.length !== 1) return { found: false, reason: 'not-a-feed' };
  const channel = channels[0]!;
  const matches = named(channel, null, 'item').filter((item) => named(item, null, 'guid').some((g) => (g.textContent ?? '').trim() === guid));
  if (matches.length === 0) return { found: false, reason: 'not-found' };
  if (matches.length > 1 || named(matches[0]!, null, 'guid').length !== 1) return { found: false, reason: 'ambiguous' };
  const own = named(matches[0]!, PODCAST_NS, 'value');
  if (own.length > 1) return { found: false, reason: 'several-blocks' };
  if (own.length === 1) return { found: true, value: readBlock(own[0]!) ?? unusableValue((own[0]!.getAttribute('method') ?? '').trim().toLowerCase().slice(0, 40) || 'unknown') };
  const show = named(channel, PODCAST_NS, 'value');
  if (show.length > 1) return { found: false, reason: 'several-blocks' };
  return { found: true, value: show.length ? readBlock(show[0]!) ?? undefined : undefined };
}
