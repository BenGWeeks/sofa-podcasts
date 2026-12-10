// Who to pay for a boost is read from the feed strictly: the text as received, well-formed XML,
// exact names (the podcast namespace exactly, case counting, direct children only), and the
// episode found as the one item whose guid AND audio address are the opened episode's, exactly.
// The reviewers' cases.
import { describe, expect, it, vi } from 'vitest';
import { MAX_EPISODES, MAX_GUID, parseFeed } from '../src/lib/feed/parse.ts';
import { boostDetails, feedGuidOf, paymentDetails, paymentDetailsFrom } from '../src/lib/feed/payment-details.ts';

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

  it('an unescaped & in the show title: not XML, so nothing (the library still reads it leniently)', () => {
    for (const guest of [GUEST, BROKEN_GUEST]) {
      const xml = feed(item('g', guest), { title: 'Tom & Jerry' });
      expect(paymentDetails(xml, opened('g'))).toEqual({ found: false, reason: 'not-xml' });
      expect(parseFeed(xml, FEED_URL).episodes).toHaveLength(1);
    }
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

describe('only from the feed the episode was opened from', () => {
  const A = 'https://a.example.com/feed.xml', B = 'https://b.example.com/feed.xml';
  const guidTag = (g: string) => `<podcast:guid>${g}</podcast:guid>`;
  // The same syndicated interview (same guid, same audio) in two shows, each paying its own host.
  const showA = feed(item('interview'), { show: guidTag('guid-a') + block('Alice') });
  const showB = feed(item('interview'), { show: guidTag('guid-b') + block('Bob') });
  const addresses = (r: ReturnType<typeof paymentDetailsFrom>): string[] | string | undefined => (r.found ? r.value?.recipients.map((x) => x.address) : r.reason);

  it('the reviewer’s case: the subscription now redirects to another show with the same episode: refused', () => {
    // Opened from A; the subscription address now leads to B.
    expect(addresses(paymentDetailsFrom({ xml: showB, finalUrl: B }, { finalUrl: A, feedGuid: 'guid-a' }, opened('interview')))).toBe('other-feed');
    // Even if B claimed A's guid, its address is not A's.
    expect(addresses(paymentDetailsFrom({ xml: showB.replace('guid-b', 'guid-a'), finalUrl: B }, { finalUrl: A, feedGuid: 'guid-a' }, opened('interview')))).toBe('other-feed');
    // From A itself: A's host.
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: A }, { finalUrl: A, feedGuid: 'guid-a' }, opened('interview')))).toEqual(['alice@pay.example.com']);
  });

  it('the address must be exactly the same; a podcast:guid, where both have one, too', () => {
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: `${A}?x=1` }, { finalUrl: A }, opened('interview')))).toBe('other-feed');
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: A.replace('https', 'HTTPS') }, { finalUrl: A }, opened('interview')))).toBe('other-feed');
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: '' }, { finalUrl: A }, opened('interview')))).toBe('other-feed');
    // Same address, but the channel's guid changed: refused.
    expect(addresses(paymentDetailsFrom({ xml: showA.replace('guid-a', 'guid-x'), finalUrl: A }, { finalUrl: A, feedGuid: 'guid-a' }, opened('interview')))).toBe('other-feed');
    // Only one side has a guid: the address decides.
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: A }, { finalUrl: A }, opened('interview')))).toEqual(['alice@pay.example.com']);
    expect(addresses(paymentDetailsFrom({ xml: feed(item('interview'), { show: block('Alice') }), finalUrl: A }, { finalUrl: A, feedGuid: 'guid-a' }, opened('interview')))).toEqual(['alice@pay.example.com']);
  });

  it('an episode saved before the address was kept can’t be tipped until its show is read again', () => {
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: A }, undefined, opened('interview')))).toBe('other-feed');
    expect(addresses(paymentDetailsFrom({ xml: showA, finalUrl: A }, {}, opened('interview')))).toBe('other-feed');
  });

  it('the channel’s guid is read strictly: exactly one, in the podcast namespace, directly in the channel', () => {
    const guidOf = (xml: string) => { const r = paymentDetails(xml, opened('interview')); return r.found ? r.feedGuid : r.reason; };
    expect(guidOf(showA)).toBe('guid-a');
    expect(guidOf(feed(item('interview'), { show: guidTag('one') + guidTag('two') }))).toBeUndefined();
    expect(guidOf(feed(item('interview'), { show: '<guid>plain</guid>' }))).toBeUndefined();
    expect(guidOf(feed(item('interview'), { show: '<podcast:guid>x</podcast:guid>', ns: 'xmlns:podcast="https://podcastindex.org/namespace/1.0/"' }))).toBeUndefined();
    expect(guidOf(feed(item('interview', guidTag('in-item'))))).toBeUndefined();
  });

  it('a read says where it came from and its strict podcast:guid; the library pins them once', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { loadFeedViaServer, Library } = await import('../src/lib/library/library.svelte.ts');
    const { memoryKV } = await import('../src/lib/kv.ts');
    const answer = { text: showA, finalUrl: A };
    const spy = vi.spyOn(api, 'fetchFeed').mockImplementation(async () => answer);
    const read = await loadFeedViaServer('https://subscribe.example.com/show');
    expect(read.show).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' });
    expect(read.show.pinned).toBeUndefined(); // the library pins, not a read

    const lib = new Library(memoryKV());
    const SUB = 'https://subscribe.example.com/show';
    await lib.subscribe(await lib.openShow(SUB));
    expect(lib.show(SUB)).toMatchObject({ pinned: { finalUrl: A, feedGuid: 'guid-a' } });
    expect(lib.show(SUB)!.moved).toBeUndefined();
    expect(lib.episodes[SUB]!.map((e) => e.feed)).toEqual([{ finalUrl: A, feedGuid: 'guid-a' }]);
    // The same feed again: nothing changes.
    await lib.refreshAll();
    expect(lib.show(SUB)!.moved).toBeUndefined();

    // The reviewer's case: A's episode queued, the subscription now leads to B, a refresh.
    const queued = lib.episodes[SUB]![0]!;
    lib.addToQueue(queued);
    Object.assign(answer, { text: showB.replace('Episode 1', 'Episode 1 (B)'), finalUrl: B });
    await lib.refreshAll();
    const show = lib.show(SUB)!;
    expect(show.moved).toBe(true);
    expect(show.pinned).toEqual({ finalUrl: A, feedGuid: 'guid-a' }); // never changed by a refresh
    expect(show.finalUrl).toBe(B); // what the last read said
    // Every copy keeps the pinned identity: the library's, the queue's.
    expect(lib.episodes[SUB]!.map((e) => e.feed)).toEqual([{ finalUrl: A, feedGuid: 'guid-a' }]);
    expect(lib.queue.map((e) => e.feed)).toEqual([{ finalUrl: A, feedGuid: 'guid-a' }]);
    // Boost from A's details (or the queue), against B read again: refused, the show has moved.
    for (const episode of [queued, lib.queue[0]!]) expect(addresses(boostDetails({ xml: showB, finalUrl: B }, show, episode))).toBe('moved');
    // Back at A's address: still moved, for good.
    Object.assign(answer, { text: showA, finalUrl: A });
    await lib.refreshAll();
    expect(lib.show(SUB)!.moved).toBe(true);

    // A show saved by an older version (nothing pinned, episodes unstamped) is pinned at its first read now.
    const old = new Library(memoryKV());
    await old.subscribe(await old.openShow(SUB));
    const saved = old.show(SUB)!;
    delete saved.pinned; delete saved.finalUrl; delete saved.feedGuid;
    for (const e of old.episodes[SUB]!) delete e.feed;
    await old.refreshAll();
    expect(old.show(SUB)!.pinned).toEqual({ finalUrl: A, feedGuid: 'guid-a' });
    expect(old.show(SUB)!.moved).toBeUndefined();
    expect(old.episodes[SUB]!.map((e) => e.feed)).toEqual([{ finalUrl: A, feedGuid: 'guid-a' }]);
    spy.mockRestore();
  });

  it('only the same guid differing marks a move: one appearing or going (a feed briefly not well-formed) does not', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { Library } = await import('../src/lib/library/library.svelte.ts');
    const { memoryKV } = await import('../src/lib/kv.ts');
    const answer = { text: feed(item('interview'), { show: block('Alice') }), finalUrl: A };
    const spy = vi.spyOn(api, 'fetchFeed').mockImplementation(async () => answer);
    const lib = new Library(memoryKV());
    const SUB = 'https://subscribe.example.com/show';
    await lib.subscribe(await lib.openShow(SUB));
    answer.text = showA; // a guid appears
    await lib.refreshAll();
    expect(lib.show(SUB)!.moved).toBeUndefined();
    expect(lib.show(SUB)!.pinned).toEqual({ finalUrl: A });
    spy.mockRestore();
  });

  it('a boost checks the episode copy against the pinned show', () => {
    const pinned = { pinned: { finalUrl: A, feedGuid: 'guid-a' } };
    const ep = (feed?: { finalUrl?: string; feedGuid?: string }) => ({ guid: 'interview', enclosure: { url: audio(1), type: 'audio/mpeg', length: 1 }, ...(feed ? { feed } : {}) });
    expect(addresses(boostDetails({ xml: showA, finalUrl: A }, pinned, ep({ finalUrl: A, feedGuid: 'guid-a' })))).toEqual(['alice@pay.example.com']);
    // A copy stamped otherwise (an older version's, from B), or with nothing: refused.
    expect(addresses(boostDetails({ xml: showA, finalUrl: A }, pinned, ep({ finalUrl: B, feedGuid: 'guid-b' })))).toBe('other-feed');
    expect(addresses(boostDetails({ xml: showA, finalUrl: A }, pinned, ep()))).toBe('other-feed');
    // No pinned show: refused.
    expect(addresses(boostDetails({ xml: showA, finalUrl: A }, undefined, ep({ finalUrl: A, feedGuid: 'guid-a' })))).toBe('other-feed');
    expect(addresses(boostDetails({ xml: showA, finalUrl: A }, {}, ep({ finalUrl: A, feedGuid: 'guid-a' })))).toBe('other-feed');
  });

  it('one strict channel-guid reader for the library and the boost: an extension element beside the real guid is tippable', async () => {
    const ext = feed(item('interview'), { show: `<ext:guid xmlns:ext="https://example.com/ext">extension-id</ext:guid>${guidTag('real-guid')}${block('Alice')}` });
    expect(feedGuidOf(ext)).toBe('real-guid');
    const { api } = await import('../src/lib/api.ts');
    const { Library } = await import('../src/lib/library/library.svelte.ts');
    const { memoryKV } = await import('../src/lib/kv.ts');
    const spy = vi.spyOn(api, 'fetchFeed').mockResolvedValue({ text: ext, finalUrl: A });
    const lib = new Library(memoryKV());
    const parsed = await lib.openShow('https://subscribe.example.com/show');
    expect(parsed.show.pinned).toEqual({ finalUrl: A, feedGuid: 'real-guid' });
    expect(addresses(boostDetails({ xml: ext, finalUrl: A }, parsed.show, parsed.episodes[0]!))).toEqual(['alice@pay.example.com']);
    // Two of them, or one only in another namespace under the podcast prefix: no guid is pinned (the parser's own reading may differ).
    for (const odd of [feed(item('interview'), { show: `${guidTag('first')}${guidTag('second')}${block('Alice')}` }), feed(item('interview'), { show: `<podcast:guid xmlns:podcast="https://example.com/not-podcast">fake</podcast:guid>${block('Alice')}` })]) {
      spy.mockResolvedValue({ text: odd, finalUrl: A });
      const read = await new Library(memoryKV()).openShow('https://subscribe.example.com/odd');
      expect(read.show.pinned).toEqual({ finalUrl: A });
    }
    spy.mockRestore();
  });
});
