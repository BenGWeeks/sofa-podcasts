// A feed for the boost dialog to read again (it pays only from a fresh parse): one episode (guid
// `e`, "One") of the show at `FEED_URL`, with `value` as the episode's own block or the show's.
import type { ValueBlock } from '../src/lib/value.ts';

export const FEED_URL = 'https://example.com/feed';
export const EPISODE_ID = `${FEED_URL}\u0001e`;

export const xmlOf = (v: ValueBlock): string => `<podcast:value type="${v.type}" method="${v.method}">${v.recipients.map((r) =>
  `<podcast:valueRecipient name="${r.name}" type="${r.type}" address="${r.address}" split="${r.split}"${r.fee ? ' fee="true"' : ''}${r.customKey ? ` customKey="${r.customKey}"` : ''}${r.customValue ? ` customValue="${r.customValue}"` : ''}/>`).join('')}</podcast:value>`;

/** The feed's XML, with `episodeValue` on the episode and `showValue` on the show (as given, or as XML). */
export function feedXml(episodeValue: ValueBlock | string | undefined, showValue: ValueBlock | string = '', guid = 'e'): string {
  const xml = (v: ValueBlock | string | undefined) => (v === undefined ? '' : typeof v === 'string' ? v : xmlOf(v));
  return `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>${xml(showValue)}
    <item><title>One</title><guid>${guid}</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/>${xml(episodeValue)}</item></channel></rss>`;
}
