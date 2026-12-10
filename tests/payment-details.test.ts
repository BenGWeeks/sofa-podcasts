// Who to pay for a boost is read from the feed strictly: well-formed XML only, the episode found
// by its whole guid among all items, exactly once. The reviewer's cases.
import { describe, expect, it } from 'vitest';
import { MAX_EPISODES, MAX_GUID, parseFeed } from '../src/lib/feed/parse.ts';
import { paymentDetails } from '../src/lib/feed/payment-details.ts';

const FEED_URL = 'https://example.com/feed';
const NODE = `02${'a'.repeat(64)}`;
const HOST = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Host" type="lnaddress" address="host@pay.example.com" split="100"/></podcast:value>`;
const GUEST = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="100"/></podcast:value>`;
const BROKEN_GUEST = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;
const item = (guid: string, value = '', n = 1) => `<item><title>Episode ${n}</title><guid>${guid}</guid><pubDate>${new Date(Date.UTC(2026, 0, 1) - n * 86_400_000).toUTCString()}</pubDate><enclosure url="https://example.com/${n}.mp3" type="audio/mpeg"/>${value}</item>`;
const feed = (items: string, title = 'The Show') => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title>${HOST}${items}</channel></rss>`;
const addressOf = (r: ReturnType<typeof paymentDetails>) => (r.found ? r.value?.recipients.map((x) => x.address) : r.reason);

describe('the episode’s payment details, read strictly', () => {
  it('finds the episode’s own block, else the show’s', () => {
    const xml = feed(item('g', GUEST, 1) + item('p', '', 2));
    expect(addressOf(paymentDetails(xml, FEED_URL, 'g'))).toEqual(['guest@pay.example.com']);
    expect(addressOf(paymentDetails(xml, FEED_URL, 'p'))).toEqual(['host@pay.example.com']);
  });

  it('an episode block that can’t be used comes back unusable, never the show’s', () => {
    const got = paymentDetails(feed(item('g', BROKEN_GUEST)), FEED_URL, 'g');
    expect(got).toMatchObject({ found: true, value: { unusable: true, recipients: [] } });
  });

  it('an unescaped & in the show title: not XML, so nothing (the library still reads it leniently)', () => {
    for (const guest of [GUEST, BROKEN_GUEST]) {
      const xml = feed(item('g', guest), 'Tom & Jerry');
      expect(paymentDetails(xml, FEED_URL, 'g')).toEqual({ found: false, reason: 'not-xml' });
      expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(1); // still in the library
    }
  });

  it('a feed that uses the podcast prefix without declaring it is still read (declaring it changes no structure)', () => {
    const xml = `<rss version="2.0"><channel><title>Show</title>${item('g', GUEST)}</channel></rss>`;
    expect(addressOf(paymentDetails(xml, FEED_URL, 'g'))).toEqual(['guest@pay.example.com']);
  });

  it('two guids that share their first 1,000 characters: a saved guid that may have been cut short never picks one', () => {
    const P = 'x'.repeat(MAX_GUID);
    // The library keeps the first 1,000 characters and drops the second as a duplicate.
    const xml = feed(item(`${P}-host-episode`, '', 1) + item(`${P}-guest-episode`, GUEST, 2));
    const lib = parseFeed(xml, FEED_URL).episodes;
    expect(lib).toHaveLength(1);
    expect(paymentDetails(xml, FEED_URL, lib[0]!.guid)).toEqual({ found: false, reason: 'cut-short' });
    // Even when one item's guid is exactly those 1,000 characters.
    expect(paymentDetails(feed(item(P, '', 1) + item(`${P}-guest`, GUEST, 2)), FEED_URL, P)).toEqual({ found: false, reason: 'cut-short' });
  });

  it('two items with the same guid: nothing (it can’t be told which)', () => {
    expect(paymentDetails(feed(item('g', '', 1) + item('g', GUEST, 2)), FEED_URL, 'g')).toEqual({ found: false, reason: 'ambiguous' });
  });

  it('an episode at position 301 (past what the library shows) is still found', () => {
    const items = Array.from({ length: 301 }, (_, i) => item(`ep-${i + 1}`, i === 300 ? GUEST : '', i + 1)).join('');
    const xml = feed(items);
    expect(parseFeed(xml, FEED_URL).episodes.some((e) => e.guid === 'ep-301')).toBe(false);
    expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(MAX_EPISODES);
    expect(addressOf(paymentDetails(xml, FEED_URL, 'ep-301'))).toEqual(['guest@pay.example.com']);
  });

  it('an item with no guid is found by its audio address, as the library keys it', () => {
    const xml = feed(`<item><title>No guid</title><enclosure url="https://example.com/a.mp3" type="audio/mpeg"/>${GUEST}</item>`);
    const lib = parseFeed(xml, FEED_URL).episodes[0]!;
    expect(addressOf(paymentDetails(xml, FEED_URL, lib.guid))).toEqual(['guest@pay.example.com']);
  });

  it('not there, not a feed, or HTML: nothing', () => {
    expect(paymentDetails(feed(item('g', GUEST)), FEED_URL, 'other')).toEqual({ found: false, reason: 'not-found' });
    expect(paymentDetails('<?xml version="1.0"?><opml><body/></opml>', FEED_URL, 'g')).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<html><body><rss><channel><item><guid>g</guid></item></channel></rss></body></html>', FEED_URL, 'g')).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<rss><channel><item><guid>g</guid>', FEED_URL, 'g')).toEqual({ found: false, reason: 'not-xml' });
    expect(paymentDetails(feed(item('g', GUEST)), FEED_URL, '')).toEqual({ found: false, reason: 'cut-short' });
  });
});
