/**
 * Who to pay for one episode, read from its feed for a boost and for nothing else. Stricter than
 * reading a feed for the library, since money goes where this says:
 *
 * - the feed must be well-formed XML (an undeclared namespace prefix is declared, nothing more):
 *   no HTML recovery, which can move an episode's payment block somewhere else in the tree;
 * - the episode is found by its whole guid (or its audio address, if it has no guid), among all
 *   the feed's items, before any display limit; exactly one item must match;
 * - a saved guid that may have been cut short (it is as long as the library keeps) never picks
 *   an item: it might be the start of another's.
 *
 * The answer is that episode's own block (possibly unusable: then nothing is paid), else the
 * show's, else none.
 */
import { declareMissingPrefixes, attr, child, children, safeUrl, text } from './xml.ts';
import { lightningValue, MAX_GUID } from './parse.ts';
import { effectiveValue, type ValueBlock } from '../value.ts';

export type PaymentLookup =
  | { found: true; value: ValueBlock | undefined }
  | { found: false; reason: 'not-xml' | 'not-a-feed' | 'not-found' | 'ambiguous' | 'cut-short' };

function strictXml(source: string): Document | null {
  const parser = new DOMParser();
  const failed = (doc: Document) => doc.getElementsByTagName('parsererror').length > 0;
  const doc = parser.parseFromString(source, 'application/xml');
  if (!failed(doc)) return doc;
  const declared = parser.parseFromString(declareMissingPrefixes(source), 'application/xml');
  return failed(declared) ? null : declared;
}

/** The episode `guid` (as the library saved it) in the feed `xml`, whose address is `feedUrl`. */
export function paymentDetails(xml: string, feedUrl: string, guid: string): PaymentLookup {
  if (!guid || guid.length >= MAX_GUID) return { found: false, reason: 'cut-short' };
  const doc = strictXml(xml.replace(/^\uFEFF/, '').trimStart());
  if (!doc) return { found: false, reason: 'not-xml' };
  const root = doc.documentElement;
  const channel = root && root.localName.toLowerCase() === 'rss' ? child(root, '', 'channel') : undefined;
  if (!channel) return { found: false, reason: 'not-a-feed' };
  // Every item, by the same key the library gives it (its guid, else its audio address), uncut.
  const matches = children(channel, '', 'item').filter((item) => {
    const own = text(child(item, '', 'guid'));
    return (own || safeUrl(attr(child(item, '', 'enclosure'), 'url'), feedUrl)) === guid;
  });
  if (matches.length === 0) return { found: false, reason: 'not-found' };
  if (matches.length > 1) return { found: false, reason: 'ambiguous' };
  return { found: true, value: effectiveValue(lightningValue(channel), lightningValue(matches[0]!, true)) };
}
