// Who to pay for a boost is read from the feed strictly: the text as received, well-formed XML,
// exact names (the podcast namespace exactly, case counting, direct children only), and the
// episode found as the one item whose guid AND audio address are the opened episode's, exactly.
// The reviewers' cases.
import { describe, expect, it, vi } from 'vitest';
import { MAX_EPISODES, MAX_GUID, parseFeed } from '../src/lib/feed/parse.ts';
import { episodeDetails, onlyEscaped, paymentDetails, readPaymentFeed, sameFeed, type FeedRead } from '../src/lib/feed/payment-details.ts';

const FEED_URL = 'https://example.com/feed';
const NS = 'https://podcastindex.org/namespace/1.0';
const NODE = `02${'a'.repeat(64)}`;
const block = (who: string, p = 'podcast') => `<${p}:value type="lightning" method="lnaddress"><${p}:valueRecipient name="${who}" type="lnaddress" address="${who.toLowerCase()}@pay.example.com" split="100"/></${p}:value>`;
const HOST = block('Host');
const GUEST = block('Guest');
const BROKEN_GUEST = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;
const audio = (n: number) => `https://example.com/${n}.mp3`;
const item = (guid: string, value = '', n = 1, extra = '') => `<item><title>Episode ${n}</title><guid>${guid}</guid>${extra}<pubDate>${new Date(Date.UTC(2026, 0, 1) - n * 86_400_000).toUTCString()}</pubDate><enclosure url="${audio(n)}" type="audio/mpeg"/>${value}</item>`;
const feed = (items: string, { title = 'The Show', show = HOST, ns = `xmlns:podcast="${NS}"` } = {}) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" ${ns}><channel><title>${title}</title>${show}${items}</channel></rss>`;
/** The opened episode: its saved guid, and its saved audio address (episode `n`'s). */
const opened = (guid: string, n = 1) => ({ guid, audioUrl: audio(n) });
const addressOf = (r: ReturnType<typeof paymentDetails>) => (r.found ? r.value?.recipients.map((x) => x.address) : r.reason);

describe('the episode’s payment details, read strictly', () => {
  it('finds the episode’s own block, else the show’s', () => {
    const xml = feed(item('g', GUEST, 1) + item('p', '', 2));
    expect(addressOf(paymentDetails(xml, opened('g', 1)))).toEqual(['guest@pay.example.com']);
    expect(addressOf(paymentDetails(xml, opened('p', 2)))).toEqual(['host@pay.example.com']);
  });

  it('an episode block that can’t be used comes back unusable, never the show’s', () => {
    expect(paymentDetails(feed(item('g', BROKEN_GUEST)), opened('g'))).toMatchObject({ found: true, value: { unusable: true, recipients: [] } });
  });

  it('the guid and the audio address must both be this item’s: either alone picks nothing', () => {
    const xml = feed(item('g', GUEST, 1) + item('h', HOST, 2));
    expect(paymentDetails(xml, { guid: 'g', audioUrl: audio(2) })).toEqual({ found: false, reason: 'ambiguous' });
    expect(paymentDetails(xml, { guid: 'g', audioUrl: 'https://example.com/other.mp3' })).toEqual({ found: false, reason: 'ambiguous' });
    expect(paymentDetails(xml, { guid: 'x', audioUrl: 'https://example.com/other.mp3' })).toEqual({ found: false, reason: 'not-found' });
    // Compared exactly: an address written differently is not the same.
    expect(paymentDetails(feed(item('g', GUEST, 1).replace(audio(1), 'https://EXAMPLE.com/1.mp3')), opened('g'))).toEqual({ found: false, reason: 'ambiguous' });
  });

  it('HIGH: an episode the library knew by its audio address (no guid) can’t borrow a replacement item’s URL-shaped guid', () => {
    const URL_GUID = audio(7);
    // Saved: no guid, so the library's id is its audio address.
    const saved = parseFeed(feed(`<item><title>Old</title><enclosure url="${URL_GUID}" type="audio/mpeg"/></item>`), FEED_URL).episodes[0]!;
    expect(saved.guid).toBe(URL_GUID);
    // Now: a replacement item with that address as its explicit guid, and another audio file, paying someone else.
    const now = feed(`<item><title>Replacement</title><guid>${URL_GUID}</guid><enclosure url="${audio(8)}" type="audio/mpeg"/>${block('Other')}</item>`);
    expect(paymentDetails(now, { guid: saved.guid, audioUrl: saved.enclosure.url })).toEqual({ found: false, reason: 'ambiguous' });
    // And a guid-less item is never found by its audio address alone.
    const guidless = feed(`<item><title>Another</title><enclosure url="${URL_GUID}" type="audio/mpeg"/>${GUEST}</item>`);
    expect(paymentDetails(guidless, { guid: URL_GUID, audioUrl: URL_GUID })).toEqual({ found: false, reason: 'not-found' });
  });

  it('HIGH: a guid the library read leniently (XHTML, or GUID in capitals) can’t pick another item with that real guid', () => {
    for (const lenient of ['<h:guid xmlns:h="http://www.w3.org/1999/xhtml">g</h:guid>', '<GUID>g</GUID>']) {
      const xml = feed(`<item><title>Mine</title>${lenient}<enclosure url="${audio(1)}" type="audio/mpeg"/>${GUEST}</item>` + item('g', block('Other'), 2));
      const saved = parseFeed(xml, FEED_URL).episodes.find((e) => e.enclosure.url === audio(1));
      const identity = { guid: saved?.guid ?? 'g', audioUrl: audio(1) };
      expect(paymentDetails(xml, identity)).toMatchObject({ found: false });
    }
  });

  it('the guid must be unique first: an episode moved to new audio, and a reissue kept its old guid and audio, pays nothing', () => {
    // Saved: guid g, audio 1. Now: the episode (guid g) on audio 2, and a reissue with guid g on audio 1.
    const xml = feed(`<item><title>Moved</title><guid>g</guid><enclosure url="${audio(2)}" type="audio/mpeg"/>${block('Moved')}</item>`
      + `<item><title>Reissue</title><guid>g</guid><enclosure url="${audio(1)}" type="audio/mpeg"/>${block('Reissue')}</item>`);
    expect(paymentDetails(xml, opened('g', 1))).toEqual({ found: false, reason: 'ambiguous' });
  });

  it('the guid is compared trimmed, otherwise exactly (as the library saves it)', () => {
    expect(addressOf(paymentDetails(feed(item('  g\n', GUEST)), opened('g')))).toEqual(['guest@pay.example.com']);
    expect(paymentDetails(feed(item('G', GUEST)), opened('g'))).toEqual({ found: false, reason: 'not-found' });
  });

  it('a podcast:value bound to another namespace is not a payment block: never preferred to the real one', () => {
    const foreign = `<podcast:value xmlns:podcast="https://evil.example/ns" type="lightning" method="lnaddress"><podcast:valueRecipient name="Evil" type="lnaddress" address="evil@pay.example.com" split="100"/></podcast:value>`;
    expect(addressOf(paymentDetails(feed(item('g', foreign + GUEST)), opened('g')))).toEqual(['guest@pay.example.com']);
    expect(addressOf(paymentDetails(feed(item('g', foreign)), opened('g')))).toEqual(['host@pay.example.com']);
    expect(addressOf(paymentDetails(feed(item('g', block('Guest', 'pc')), { show: block('Host', 'pc'), ns: `xmlns:pc="${NS}"` }), opened('g')))).toEqual(['guest@pay.example.com']);
  });

  it('case counts: a `Value` (or a namespace URI in other case) is not a value block', () => {
    expect(addressOf(paymentDetails(feed(item('g', GUEST.replace(/podcast:value/g, 'podcast:Value'))), opened('g')))).toEqual(['host@pay.example.com']);
    expect(addressOf(paymentDetails(feed(item('g', GUEST), { show: '', ns: `xmlns:podcast="${NS.toUpperCase()}"` }), opened('g')))).toBeUndefined();
  });

  it('two guids or two enclosures on the item, or more than one value block on the item or the channel: nothing', () => {
    expect(paymentDetails(feed(item('g', GUEST, 1, '<guid>other</guid>')), opened('g'))).toEqual({ found: false, reason: 'ambiguous' });
    expect(paymentDetails(feed(item('g', GUEST, 1, `<enclosure url="${audio(1)}" type="audio/mpeg"/>`)), opened('g'))).toEqual({ found: false, reason: 'ambiguous' });
    expect(paymentDetails(feed(item('g', GUEST + block('Second'))), opened('g'))).toEqual({ found: false, reason: 'several-blocks' });
    expect(paymentDetails(feed(item('g'), { show: HOST + block('Other') }), opened('g'))).toEqual({ found: false, reason: 'several-blocks' });
    // Counted before either is chosen: two on the channel stop it even when the episode has its own.
    expect(paymentDetails(feed(item('g', GUEST), { show: HOST + block('Other') }), opened('g'))).toEqual({ found: false, reason: 'several-blocks' });
  });

  it('a value block deeper than a direct child doesn’t count', () => {
    const nested = `<item><title>E</title><guid>g</guid><enclosure url="${audio(1)}" type="audio/mpeg"/><x>${GUEST}</x></item>`;
    expect(addressOf(paymentDetails(feed(nested), opened('g')))).toEqual(['host@pay.example.com']);
  });

  it('an undeclared prefix is not XML: nothing (no repair)', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Show</title>${item('g', GUEST)}</channel></rss>`;
    expect(paymentDetails(xml, opened('g'))).toEqual({ found: false, reason: 'not-xml' });
    expect(parseFeed(xml, FEED_URL).episodes[0]?.value?.recipients[0]?.address).toBe('guest@pay.example.com');
  });

  it('the text is parsed exactly as received: leading whitespace before the declaration is an error', () => {
    expect(paymentDetails(`\n  ${feed(item('g', GUEST))}`, opened('g'))).toEqual({ found: false, reason: 'not-xml' });
  });

  it('an entity XML doesn’t know (&nbsp;) in the show title: not XML, so nothing (the library still reads it leniently)', () => {
    for (const guest of [GUEST, BROKEN_GUEST]) {
      const xml = feed(item('g', guest), { title: 'Tom&nbsp;Jerry' });
      expect(paymentDetails(xml, opened('g'))).toEqual({ found: false, reason: 'not-xml' });
      expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(1);
    }
  });

  it('well-formed XML is read as received, its own declared entities included (split="&_share;": 75/25 on the show page and in Boost)', () => {
    const shares = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="&_share;"/><podcast:valueRecipient name="Producer" type="lnaddress" address="producer@pay.example.com" split="25"/></podcast:value>`;
    const xml = feed(item('interview', shares)).replace('<rss ', '<!DOCTYPE rss [<!ENTITY _share "75">]><rss ');
    const splits = (v: { recipients: { address: string; split: number }[] } | undefined) => v?.recipients.map((r) => [r.address, r.split]);
    const want = [['guest@pay.example.com', 75], ['producer@pay.example.com', 25]];
    expect(splits(parseFeed(xml, FEED_URL).episodes[0]?.value)).toEqual(want);
    const boost = paymentDetails(xml, opened('interview'));
    expect(boost.found && splits(boost.value)).toEqual(want);
  });

  it('a declared entity (split="&_share;") beside a bare & (“Tom & Jerry”): the show page escapes the & and keeps the entity (75/25); Boost never repairs a feed that declares entities: nothing is paid', () => {
    const shares = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="&_share;"/><podcast:valueRecipient name="Producer" type="lnaddress" address="producer@pay.example.com" split="25"/></podcast:value>`;
    const xml = feed(item('interview', shares), { title: 'Tom & Jerry' }).replace('<rss ', '<!DOCTYPE rss [<!ENTITY _share "75">]><rss ');
    const splits = (v: { recipients: { address: string; split: number }[] } | undefined) => v?.recipients.map((r) => [r.address, r.split]);
    expect(splits(parseFeed(xml, FEED_URL).episodes[0]?.value)).toEqual([['guest@pay.example.com', 75], ['producer@pay.example.com', 25]]);
    expect(paymentDetails(xml, opened('interview'))).toEqual({ found: false, reason: 'not-xml' });
    expect(paymentDetails(xml.replace('<!ENTITY', '<!entity'), opened('interview'))).toEqual({ found: false, reason: 'not-xml' });
    // A document type with no entities is never repaired for a payment either: its quoted identifiers can hold markup-like text.
    const doctypeOnly = feed(item('interview', shares), { title: 'Tom & Jerry' }).replace('<rss ', '<!DOCTYPE rss SYSTEM "x <!-- y">\n<rss ');
    expect(paymentDetails(doctypeOnly, opened('interview'))).toEqual({ found: false, reason: 'not-xml' });
  });

  it('GPT’s replay: entities named in Arabic (&حصة; 25 for the host, &حصة٢; 75 for the guest, an Arabic-Indic digit in it) beside “Tom & Jerry”: Boost pays nothing; the show page keeps 25/75', () => {
    const shares = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Host" type="lnaddress" address="host@pay.example.com" split="&حصة;"/><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="&حصة٢;"/></podcast:value>`;
    const declared = (title: string) => feed(item('interview', shares), { title }).replace('<rss ', '<!DOCTYPE rss [<!ENTITY حصة "25"><!ENTITY حصة٢ "75">]><rss ');
    const splits = (v: { recipients: { address: string; split: number }[] } | undefined) => v?.recipients.map((r) => [r.address, r.split]);
    const want = [['host@pay.example.com', 25], ['guest@pay.example.com', 75]];
    const xml = declared('Tom & Jerry');
    expect(paymentDetails(xml, opened('interview'))).toEqual({ found: false, reason: 'not-xml' });
    expect(splits(parseFeed(xml, FEED_URL).episodes[0]?.value)).toEqual(want);
    // Well-formed (“Tom &amp; Jerry”): read as received, in Boost too.
    const boost = paymentDetails(declared('Tom &amp; Jerry'), opened('interview'));
    expect(boost.found && splits(boost.value)).toEqual(want);
  });

  it('GPT’s replay: a “<!--” inside a processing instruction, then CDATA holding “-->”: the CDATA kept exactly, so two items with guid “draft --> R&D” are still two (ambiguous: nothing paid)', () => {
    const PI = '<?sofa-note keep <!-- out ?>';
    const guid = '<![CDATA[draft --> R&D]]>';
    const withPi = (items: string) => feed(items, { title: 'Tom & Jerry' }).replace('?><rss', `?>${PI}<rss`);
    expect(paymentDetails(withPi(item(guid, GUEST, 1) + item(guid, '', 2)), opened('draft --> R&D', 1))).toEqual({ found: false, reason: 'ambiguous' });
    // One such item: found by its guid as written, and paid as the show page reads it.
    const one = withPi(item(guid, GUEST, 1));
    expect(addressOf(paymentDetails(one, opened('draft --> R&D', 1)))).toEqual(['guest@pay.example.com']);
    expect(parseFeed(one, FEED_URL).episodes[0]?.guid).toBe('draft --> R&D');
  });

  it('belt and braces: a repair is used only if taking out every “amp;” it put in gives the text as received, exactly', async () => {
    const { repairAmpersands } = await import('../src/lib/feed/xml.ts');
    const xml = '<t>Tom & Jerry</t><![CDATA[R&D]]><u>R & B</u>';
    const repair = repairAmpersands(xml);
    expect(onlyEscaped(repair, xml)).toBe(true);
    expect(onlyEscaped({ ...repair, text: repair.text.replace('R&D', 'R&amp;D') }, xml)).toBe(false); // changed elsewhere
    expect(onlyEscaped({ ...repair, inserted: [repair.inserted[0]! + 1, ...repair.inserted.slice(1)] }, xml)).toBe(false); // not where it says
    expect(onlyEscaped({ ...repair, inserted: repair.inserted.slice(1) }, xml)).toBe(false); // one not said
  });

  it('a processing instruction, comment or CDATA left open: the repair failed, so nothing is paid', () => {
    for (const open of ['<?never closed', '<!-- never closed', '<![CDATA[never closed']) {
      const xml = feed(item('g', GUEST), { title: 'Tom & Jerry' }).replace('</channel>', `${open}</channel>`);
      expect(paymentDetails(xml, opened('g'))).toEqual({ found: false, reason: 'not-xml' });
    }
  });

  it('a bare & (“Tom & Jerry”, “R&B”): not well-formed, so escaped and read again, as the show page does: Boost finds the same recipients', () => {
    const xml = feed(item('g', GUEST, 1, '<description>R&B and more</description>') + item('p', '', 2), { title: 'Tom & Jerry' });
    const page = parseFeed(xml, FEED_URL);
    const pageOf = (guid: string) => (page.episodes.find((e) => e.guid === guid)?.value ?? page.show.value)?.recipients.map((x) => x.address);
    expect(pageOf('g')).toEqual(['guest@pay.example.com']);
    expect(pageOf('p')).toEqual(['host@pay.example.com']);
    expect(addressOf(paymentDetails(xml, opened('g', 1)))).toEqual(pageOf('g'));
    expect(addressOf(paymentDetails(xml, opened('p', 2)))).toEqual(pageOf('p'));
    const read = readPaymentFeed({ xml, finalUrl: FEED_URL });
    expect(typeof read === 'string' ? read : read.title).toBe('Tom & Jerry');
    // A bare & in CDATA is the CDATA's, as ever; a valid entity is left as it is.
    const kept = feed(item('g', GUEST), { title: '<![CDATA[Tom & Jerry]]> &amp; friends' });
    expect(addressOf(paymentDetails(kept, opened('g')))).toEqual(['guest@pay.example.com']);
    expect((readPaymentFeed({ xml: kept, finalUrl: FEED_URL }) as FeedRead).title).toBe('Tom & Jerry & friends');
  });

  it('two guids that share their first 1,000 characters: a saved guid that may have been cut short never picks one', () => {
    const P = 'x'.repeat(MAX_GUID);
    const xml = feed(item(`${P}-host-episode`, '', 1) + item(`${P}-guest-episode`, GUEST, 2));
    const lib = parseFeed(xml, FEED_URL).episodes;
    expect(lib).toHaveLength(1);
    expect(paymentDetails(xml, { guid: lib[0]!.guid, audioUrl: lib[0]!.enclosure.url })).toEqual({ found: false, reason: 'cut-short' });
    expect(paymentDetails(feed(item(P, '', 1) + item(`${P}-guest`, GUEST, 2)), opened(P, 1))).toEqual({ found: false, reason: 'cut-short' });
  });

  it('two items with the same guid and audio: nothing', () => {
    expect(paymentDetails(feed(item('g', '', 1) + item('g', GUEST, 1)), opened('g'))).toEqual({ found: false, reason: 'ambiguous' });
  });

  it('an episode at position 301 (past what the library shows) is still found', () => {
    const xml = feed(Array.from({ length: 301 }, (_, i) => item(`ep-${i + 1}`, i === 300 ? GUEST : '', i + 1)).join(''));
    expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(MAX_EPISODES);
    expect(parseFeed(xml, FEED_URL).episodes.some((e) => e.guid === 'ep-301')).toBe(false);
    expect(addressOf(paymentDetails(xml, opened('ep-301', 301)))).toEqual(['guest@pay.example.com']);
  });

  it('not there, not a feed, or HTML: nothing', () => {
    expect(paymentDetails(feed(item('g', GUEST)), { guid: 'other', audioUrl: 'https://example.com/other.mp3' })).toEqual({ found: false, reason: 'not-found' });
    expect(paymentDetails('<?xml version="1.0"?><opml><body/></opml>', opened('g'))).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<html><body><rss><channel><item><guid>g</guid></item></channel></rss></body></html>', opened('g'))).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails(`<rss xmlns="https://example.com/ns"><channel><item><guid>g</guid></item></channel></rss>`, opened('g'))).toEqual({ found: false, reason: 'not-a-feed' });
    expect(paymentDetails('<rss><channel><item><guid>g</guid>', opened('g'))).toEqual({ found: false, reason: 'not-xml' });
    expect(paymentDetails(feed(item('g', GUEST)), opened(''))).toEqual({ found: false, reason: 'cut-short' });
  });
});

describe('only from the feed the owner confirmed', () => {
  const A = 'https://a.example.com/feed.xml', B = 'https://b.example.com/feed.xml';
  const guidTag = (g: string) => `<podcast:guid>${g}</podcast:guid>`;
  // The same syndicated interview (same guid, same audio) in two shows, each paying its own host.
  const showA = feed(item('interview'), { show: guidTag('guid-a') + block('Alice') });
  const showB = feed(item('interview'), { show: guidTag('guid-b') + block('Bob') });
  const read = (xml: string, finalUrl = A) => readPaymentFeed({ xml, finalUrl }) as FeedRead;

  it('one read: the final host, the channel’s title and its strict guid, with the channel the episode is found in', () => {
    const r = read(showA);
    expect([r.finalUrl, r.host, r.title, r.feedGuid]).toEqual([A, 'a.example.com', 'The Show', 'guid-a']);
    const found = episodeDetails(r.channel, opened('interview'));
    expect(found.found && found.value?.recipients.map((x) => x.address)).toEqual(['alice@pay.example.com']);
  });

  it('exactly the confirmed feed: the same final address, and the guid when the confirmed one has one', () => {
    expect(sameFeed({ finalUrl: A, feedGuid: 'guid-a' }, read(showA))).toBe(true);
    expect(sameFeed({ finalUrl: A }, read(feed(item('interview'))))).toBe(true);
    // The reviewer's case: the subscription now leads to another show with the same episode.
    expect(sameFeed({ finalUrl: A, feedGuid: 'guid-a' }, read(showB, B))).toBe(false);
    // Even if B claimed A's guid, its address is not A's.
    expect(sameFeed({ finalUrl: A, feedGuid: 'guid-a' }, read(showB.replace('guid-b', 'guid-a'), B))).toBe(false);
    expect(sameFeed({ finalUrl: A }, read(showA, `${A}?x=1`))).toBe(false);
    // Same address, another guid; or the guid gone: changed.
    expect(sameFeed({ finalUrl: A, feedGuid: 'guid-a' }, read(showA.replace('guid-a', 'guid-x')))).toBe(false);
    expect(sameFeed({ finalUrl: A, feedGuid: 'guid-a' }, read(feed(item('interview'))))).toBe(false);
    // Confirmed without a guid, read with one: changed too (asked again).
    expect(sameFeed({ finalUrl: A }, read(showA))).toBe(false);
    // Nothing confirmed: never the same.
    expect(sameFeed(undefined, read(showA))).toBe(false);
  });

  it('too big is refused before it is parsed at all; not https, not XML, not one rss channel: refused', () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const big = feed(item('interview') + `<!-- ${'x'.repeat(5_000_001)} -->`);
    expect(readPaymentFeed({ xml: big, finalUrl: A })).toBe('too-big');
    expect(paymentDetails(big, opened('interview'))).toEqual({ found: false, reason: 'too-big' });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(readPaymentFeed({ xml: showA, finalUrl: 'http://a.example.com/feed.xml' })).toBe('not-https');
    expect(readPaymentFeed({ xml: showA, finalUrl: '' })).toBe('not-https');
    expect(readPaymentFeed({ xml: showA.replace('<channel>', '<channel>&nbsp;'), finalUrl: A })).toBe('not-xml');
    expect(readPaymentFeed({ xml: '<?xml version="1.0"?><feed/>', finalUrl: A })).toBe('not-a-feed');
  });

  it('the channel’s guid is read strictly: exactly one, in the podcast namespace, directly in the channel', () => {
    const guidOf = (xml: string) => read(xml).feedGuid;
    expect(guidOf(showA)).toBe('guid-a');
    expect(guidOf(feed(item('interview'), { show: guidTag('one') + guidTag('two') }))).toBeUndefined();
    expect(guidOf(feed(item('interview'), { show: '<guid>plain</guid>' }))).toBeUndefined();
    expect(guidOf(feed(item('interview'), { show: '<podcast:guid>x</podcast:guid>', ns: 'xmlns:podcast="https://podcastindex.org/namespace/1.0/"' }))).toBeUndefined();
    expect(guidOf(feed(item('interview', guidTag('in-item'))))).toBeUndefined();
    // An extension element beside the real one doesn't count.
    expect(guidOf(feed(item('interview'), { show: `<ext:guid xmlns:ext="https://example.com/ext">extension-id</ext:guid>${guidTag('real-guid')}` }))).toBe('real-guid');
  });

  it('the item only in the confirmed read: an exact guid, then the enclosure; two with that guid is ambiguous', () => {
    const two = feed(item('interview', '', 1) + item('interview', '', 2));
    expect(episodeDetails(read(two).channel, opened('interview'))).toEqual({ found: false, reason: 'ambiguous' });
    expect(episodeDetails(read(showA).channel, opened('interview', 2))).toEqual({ found: false, reason: 'ambiguous' });
    expect(episodeDetails(read(showA).channel, opened('other'))).toEqual({ found: false, reason: 'not-found' });
  });
});
