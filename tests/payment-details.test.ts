// Who to pay for a boost is read from the feed strictly: the text as received, well-formed XML,
// exact names (the podcast namespace exactly, case counting, direct children only), the episode
// found by its own whole guid among all items, exactly once. The reviewers' cases.
import { describe, expect, it } from 'vitest';
import { MAX_EPISODES, MAX_GUID, parseFeed } from '../src/lib/feed/parse.ts';
import { paymentDetails } from '../src/lib/feed/payment-details.ts';

const FEED_URL = 'https://example.com/feed';
const NS = 'https://podcastindex.org/namespace/1.0';
const NODE = `02${'a'.repeat(64)}`;
const block = (who: string, p = 'podcast') => `<${p}:value type="lightning" method="lnaddress"><${p}:valueRecipient name="${who}" type="lnaddress" address="${who.toLowerCase()}@pay.example.com" split="100"/></${p}:value>`;
const HOST = block('Host');
const GUEST = block('Guest');
const BROKEN_GUEST = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;
const item = (guid: string, value = '', n = 1, extra = '') => `<item><title>Episode ${n}</title><guid>${guid}</guid>${extra}<pubDate>${new Date(Date.UTC(2026, 0, 1) - n * 86_400_000).toUTCString()}</pubDate><enclosure url="https://example.com/${n}.mp3" type="audio/mpeg"/>${value}</item>`;
const feed = (items: string, { title = 'The Show', show = HOST, ns = `xmlns:podcast="${NS}"` } = {}) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" ${ns}><channel><title>${title}</title>${show}${items}</channel></rss>`;
const addressOf = (r: ReturnType<typeof paymentDetails>) => (r.found ? r.value?.recipients.map((x) => x.address) : r.reason);

describe('the episode’s payment details, read strictly', () => {
  it('finds the episode’s own block, else the show’s', () => {
    const xml = feed(item('g', GUEST, 1) + item('p', '', 2));
    expect(addressOf(paymentDetails(xml, 'g'))).toEqual(['guest@pay.example.com']);
    expect(addressOf(paymentDetails(xml, 'p'))).toEqual(['host@pay.example.com']);
  });

  it('an episode block that can’t be used comes back unusable, never the show’s', () => {
    expect(paymentDetails(feed(item('g', BROKEN_GUEST)), 'g')).toMatchObject({ found: true, value: { unusable: true, recipients: [] } });
  });

  it('a podcast:value bound to another namespace is not a payment block: never preferred to the real one', () => {
    const foreign = `<podcast:value xmlns:podcast="https://evil.example/ns" type="lightning" method="lnaddress"><podcast:valueRecipient name="Evil" type="lnaddress" address="evil@pay.example.com" split="100"/></podcast:value>`;
    expect(addressOf(paymentDetails(feed(item('g', foreign + GUEST)), 'g'))).toEqual(['guest@pay.example.com']);
    // Only the foreign one on the episode: it is ignored, and the show's is used.
    expect(addressOf(paymentDetails(feed(item('g', foreign)), 'g'))).toEqual(['host@pay.example.com']);
    // The real namespace under another prefix is the real thing.
    expect(addressOf(paymentDetails(feed(item('g', block('Guest', 'pc')), { show: block('Host', 'pc'), ns: `xmlns:pc="${NS}"` }), 'g'))).toEqual(['guest@pay.example.com']);
  });

  it('case counts: a `Value` (or a namespace URI in other case) is not a value block', () => {
    const capital = GUEST.replace(/podcast:value/g, 'podcast:Value');
    expect(addressOf(paymentDetails(feed(item('g', capital)), 'g'))).toEqual(['host@pay.example.com']);
    const upperNs = feed(item('g', GUEST), { show: '', ns: `xmlns:podcast="${NS.toUpperCase()}"` });
    expect(addressOf(paymentDetails(upperNs, 'g'))).toBeUndefined();
  });

  it('an XHTML guid is not the item’s guid', () => {
    const xhtml = `<item><title>Episode 1</title><h:guid xmlns:h="http://www.w3.org/1999/xhtml">g</h:guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg"/>${GUEST}</item>`;
    expect(paymentDetails(feed(xhtml), 'g')).toEqual({ found: false, reason: 'not-found' });
  });

  it('two guids on one item, or two value blocks on the matching item (or the channel): nothing', () => {
    expect(paymentDetails(feed(item('g', GUEST, 1, '<guid>other</guid>')), 'g')).toEqual({ found: false, reason: 'ambiguous' });
    expect(paymentDetails(feed(item('g', GUEST + block('Second'))), 'g')).toEqual({ found: false, reason: 'several-blocks' });
    expect(paymentDetails(feed(item('g'), { show: HOST + block('Other') }), 'g')).toEqual({ found: false, reason: 'several-blocks' });
  });

  it('a value block deeper than a direct child doesn’t count', () => {
    const nested = `<item><title>E</title><guid>g</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg"><x>${GUEST}</x></enclosure></item>`;
    expect(addressOf(paymentDetails(feed(nested), 'g'))).toEqual(['host@pay.example.com']);
  });

  it('an undeclared prefix is not XML: nothing (no repair)', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Show</title>${item('g', GUEST)}</channel></rss>`;
    expect(paymentDetails(xml, 'g')).toEqual({ found: false, reason: 'not-xml' });
    expect(parseFeed(xml, FEED_URL).episodes[0]?.value?.recipients[0]?.address).toBe('guest@pay.example.com'); // the library still reads it
  });

  it('the text is parsed exactly as received: leading whitespace before the declaration is an error', () => {
    expect(paymentDetails(`\n  ${feed(item('g', GUEST))}`, 'g')).toEqual({ found: false, reason: 'not-xml' });
  });

  it('an unescaped & in the show title: not XML, so nothing (the library still reads it leniently)', () => {
    for (const guest of [GUEST, BROKEN_GUEST]) {
      const xml = feed(item('g', guest), { title: 'Tom & Jerry' });
      expect(paymentDetails(xml, 'g')).toEqual({ found: false, reason: 'not-xml' });
      expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(1);
    }
  });

  it('two guids that share their first 1,000 characters: a saved guid that may have been cut short never picks one', () => {
    const P = 'x'.repeat(MAX_GUID);
    const xml = feed(item(`${P}-host-episode`, '', 1) + item(`${P}-guest-episode`, GUEST, 2));
    const lib = parseFeed(xml, FEED_URL).episodes;
    expect(lib).toHaveLength(1);
    expect(paymentDetails(xml, lib[0]!.guid)).toEqual({ found: false, reason: 'cut-short' });
    expect(paymentDetails(feed(item(P, '', 1) + item(`${P}-guest`, GUEST, 2)), P)).toEqual({ found: false, reason: 'cut-short' });
  });

  it('two items with the same guid: nothing', () => {
    expect(paymentDetails(feed(item('g', '', 1) + item('g', GUEST, 2)), 'g')).toEqual({ found: false, reason: 'ambiguous' });
  });

  it('a URL-shaped guid that has left the feed is not found in a guid-less item with that audio address', () => {
    const URL_GUID = 'https://example.com/7.mp3';
    const guidless = `<item><title>Another</title><enclosure url="${URL_GUID}" type="audio/mpeg"/>${GUEST}</item>`;
    expect(paymentDetails(feed(guidless), URL_GUID)).toEqual({ found: false, reason: 'not-found' });
    // The library says how each was known: the saved one by its guid, the other by its audio address.
    expect(parseFeed(feed(item(URL_GUID)), FEED_URL).episodes[0]).toMatchObject({ guid: URL_GUID, idKind: 'guid' });
    expect(parseFeed(feed(guidless), FEED_URL).episodes[0]).toMatchObject({ guid: URL_GUID, idKind: 'enclosure' });
  });

  it('an episode at position 301 (past what the library shows) is still found', () => {
    const xml = feed(Array.from({ length: 301 }, (_, i) => item(`ep-${i + 1}`, i === 300 ? GUEST : '', i + 1)).join(''));
    expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(MAX_EPISODES);
    expect(parseFeed(xml, FEED_URL).episodes.some((e) => e.guid === 'ep-301')).toBe(false);
    expect(addressOf(paymentDetails(xml, 'ep-301'))).toEqual(['guest@pay.example.com']);
  });

  it('not there, not a feed, or HTML: nothing', () => {
    expect(paymentDetails(feed(item('g', GUEST)), 'other')).toEqual({ found: false, reason: 'not-found' });
    expect(paymentDetails('<?xml version="1.0"?><opml><body/></opml>', 'g')).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<html><body><rss><channel><item><guid>g</guid></item></channel></rss></body></html>', 'g')).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails(`<rss xmlns="https://example.com/ns"><channel><item><guid>g</guid></item></channel></rss>`, 'g')).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<rss><channel><item><guid>g</guid>', 'g')).toEqual({ found: false, reason: 'not-xml' });
    expect(paymentDetails(feed(item('g', GUEST)), '')).toEqual({ found: false, reason: 'cut-short' });
  });
});
