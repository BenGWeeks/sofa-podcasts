/**
 * Who to pay for one episode, read from its feed for a boost and for nothing else. Money goes
 * where this says, so it has its own small reader and none of the library's leniency, and it
 * trusts nothing the library decided about which item is which:
 *
 * - the text is parsed as received, as XML (well-formed XML keeps its exact meaning, its own
 *   declared entities included). Not well-formed: the one repair, so a boost reads what the show
 *   page does, is the library's first (xml.ts, parseXml): an "&" that starts no entity escaped,
 *   and parsed again, never in a feed with a document type (`<!DOCTYPE`: its entities could decide a
 *   split or an address), nor one with a processing instruction, comment or CDATA left
 *   open, and only if the repair is the text as received with "amp;" put in, nothing else. Any error then, and nothing is paid (no HTML recovery, no
 *   other repairs, not even leading whitespace trimmed);
 * - names are exact: an `rss` root and its one `channel`, and an item's `guid` and `enclosure`, in
 *   no namespace; a `value` and its `valueRecipient`s in the podcast namespace, exactly
 *   one of its URIs (`https://podcastindex.org/namespace/1.0`, or the GitHub address the spec
 *   gave first: src/lib/feed/namespace.ts, the same list the library reads with; case counts,
 *   prefixes don't). Only direct children
 *   count: of the channel for the show, of the item for the episode. Anything else is ignored;
 * - the episode is found by its guid first: exactly one item in the whole feed (before any
 *   display limit) may have that `guid` (compared trimmed, otherwise exact, as the library saves
 *   it); none, or two or more, and nothing is paid. Only then must that item's one `enclosure`
 *   `url` be the opened episode's saved audio address, exactly. A saved guid that may have been
 *   cut short (as long as the library keeps) never picks one;
 * - an item, or the channel, with more than one value block pays nothing: which one is meant
 *   can't be known.
 *
 * The trust model: the feed's publisher decides who gets paid for their show, and the owner
 * decides which feed that is. They confirm it in Boost (the final host and the channel's title,
 * from Boost's own read), and Sofa asks again whenever a read differs from what they confirmed.
 * Recipients come only from that confirmed read, an ambiguous match pays nothing, and the
 * recipient is shown before anything is paid. What a publisher contradicts in their own feed (items sharing an
 * audio file, an XHTML guid beside a real one) is theirs to answer for.
 *
 * The answer is that episode's own block (unusable if it can't be paid as written: then nothing
 * is paid), else the show's, else none.
 */
import { MAX_FEED_CHARS, MAX_GUID } from './parse.ts';
import { channelGuidOf, named, namedPodcast, PODCAST_NS, rssChannel } from './strict.ts';
import { repairAmpersands, type AmpersandRepair } from './xml.ts';
import type { TipFeed } from './tip-feeds.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../value.ts';

export { channelGuidOf, PODCAST_NS };

export type PaymentLookup =
  | { found: true; value: ValueBlock | undefined }
  | { found: false; reason: ReadFailure | 'not-found' | 'ambiguous' | 'cut-short' | 'several-blocks' };

/** Why a feed read can't be used at all. */
export type ReadFailure = 'too-big' | 'not-https' | 'not-xml' | 'not-a-feed';

/**
 * One read of a show's feed for a boost, parsed once, strictly: what it says of its identity (the
 * https address it was finally read from, its strict podcast:guid), what the owner is shown (the
 * host and the channel's title), and its channel, where the episode is then looked for.
 */
export interface FeedRead { channel: Element; finalUrl: string; feedGuid?: string; host: string; title: string }

/**
 * Read `fetched` for a boost: its size first (a feed over the limit is never parsed), then https,
 * then one strict parse, as received. That one parse serves both the identity and the recipients.
 */
export function readPaymentFeed(fetched: { xml: string; finalUrl: string }): FeedRead | ReadFailure {
  if (fetched.xml.length > MAX_FEED_CHARS) return 'too-big';
  if (!fetched.finalUrl.startsWith('https://')) return 'not-https';
  let host: string;
  try { host = new URL(fetched.finalUrl).host; } catch { return 'not-https'; }
  const channel = channelOf(fetched.xml);
  if (typeof channel === 'string') return channel;
  const feedGuid = channelGuidOf(channel);
  const title = (named(channel, null, 'title')[0]?.textContent ?? '').trim().slice(0, 200);
  return { channel, finalUrl: fetched.finalUrl, ...(feedGuid ? { feedGuid } : {}), host, title };
}

/**
 * Is this read exactly the feed the owner confirmed? The same final address, and the same
 * podcast:guid when the confirmed one has one. One confirmed without a guid meeting a read with
 * one is not the same: the feed has changed, so the owner is asked again.
 */
export function sameFeed(pin: Pick<TipFeed, 'finalUrl' | 'feedGuid'> | undefined, read: Pick<FeedRead, 'finalUrl' | 'feedGuid'>): boolean {
  if (!pin || pin.finalUrl !== read.finalUrl) return false;
  return pin.feedGuid ? read.feedGuid === pin.feedGuid : !read.feedGuid;
}

/** The opened episode, as it was saved: the two things that must both match one item. */
export interface SavedIdentity { guid: string; audioUrl: string }

/** One podcast:value block, read exactly: its own recipients only. */
function readBlock(el: Element): ValueBlock | null {
  const a = (e: Element, n: string) => (e.getAttribute(n) ?? '').trim();
  const recipients = namedPodcast(el, 'valueRecipient').map((r) => ({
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

/** The repair, with every "amp;" it put in taken out again, is the text as received, exactly. */
export function onlyEscaped(repair: AmpersandRepair, xml: string): boolean {
  let back = '', at = 0;
  for (const k of repair.inserted) {
    if (k < at || repair.text[k - 1] !== '&' || !repair.text.startsWith('amp;', k)) return false;
    back += repair.text.slice(at, k);
    at = k + 4;
  }
  return back + repair.text.slice(at) === xml;
}

/** The one channel of a well-formed RSS document, else why not. */
function channelOf(xml: string): Element | 'not-xml' | 'not-a-feed' {
  const failed = (d: Document) => d.getElementsByTagName('parsererror').length > 0;
  let doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (failed(doc)) {
    // A feed with a document type is never repaired for a payment: entities it declares could
    // decide a split or an address, and its quoted identifiers can hold text that looks like
    // markup. Without one, only the predefined five and numeric references are left, which the
    // repair tells from a bare "&" exactly.
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return 'not-xml';
    const repair = repairAmpersands(xml);
    // A processing instruction, comment or CDATA left open is a failed repair; and what was read
    // must be the text as received with "amp;" put in, nothing else (checked again, here).
    if (!repair.complete || !repair.inserted.length || !onlyEscaped(repair, xml)) return 'not-xml';
    doc = new DOMParser().parseFromString(repair.text, 'application/xml');
    if (failed(doc)) return 'not-xml';
  }
  return rssChannel(doc) ?? 'not-a-feed';
}

/** The opened episode (`saved`) in the feed `xml`, read alone (size first, then one strict parse). */
export function paymentDetails(xml: string, saved: SavedIdentity): PaymentLookup {
  if (xml.length > MAX_FEED_CHARS) return { found: false, reason: 'too-big' };
  const channel = channelOf(xml);
  if (typeof channel === 'string') return { found: false, reason: channel };
  return episodeDetails(channel, saved);
}

/** The opened episode (`saved`) in a feed's channel, already read (readPaymentFeed). */
export function episodeDetails(channel: Element, saved: SavedIdentity): PaymentLookup {
  const { guid, audioUrl } = saved;
  if (!guid || guid.length >= MAX_GUID) return { found: false, reason: 'cut-short' };
  if (!audioUrl) return { found: false, reason: 'not-found' };
  // The guid first: exactly one item in the feed may have it.
  const guidOf = (item: Element) => named(item, null, 'guid');
  const byGuid = named(channel, null, 'item').filter((item) => guidOf(item).some((g) => (g.textContent ?? '').trim() === guid));
  if (byGuid.length === 0) return { found: false, reason: 'not-found' };
  if (byGuid.length > 1) return { found: false, reason: 'ambiguous' };
  // Then that item: one guid, and one enclosure whose url is the opened episode's audio, exactly.
  const item = byGuid[0]!, g = guidOf(item), e = named(item, null, 'enclosure');
  if (g.length !== 1 || e.length !== 1 || e[0]!.getAttribute('url') !== audioUrl) return { found: false, reason: 'ambiguous' };
  // Both counted before either is chosen.
  const own = namedPodcast(item, 'value');
  const show = namedPodcast(channel, 'value');
  if (own.length > 1 || show.length > 1) return { found: false, reason: 'several-blocks' };
  if (own.length === 1) return { found: true, value: readBlock(own[0]!) ?? unusableValue((own[0]!.getAttribute('method') ?? '').trim().toLowerCase().slice(0, 40) || 'unknown') };
  return { found: true, value: show.length ? readBlock(show[0]!) ?? undefined : undefined };
}
