// The podcast namespace has two addresses: the one the spec gives now, and the GitHub address it
// gave first, which older feeds (Podcasting 2.0's own among them) still declare. The show page reads
// with the library's lenient reader and Boost with its strict one; both take the namespace from one
// list (src/lib/feed/namespace.ts), so a show the page says takes tips is one Boost can pay.
import { describe, expect, it } from 'vitest';
import { isPodcastNamespace, LEGACY_PODCAST_NS, PODCAST_NAMESPACES, PODCAST_NS } from '../src/lib/feed/namespace.ts';
import { parseFeed } from '../src/lib/feed/parse.ts';
import { paymentDetails, readPaymentFeed } from '../src/lib/feed/payment-details.ts';
import { NS } from '../src/lib/feed/xml.ts';

const REC = (p: string, who: string) => `<${p}:valueRecipient name="${who}" type="lnaddress" address="${who.toLowerCase()}@pay.example.com" split="50"/>`;

const FEED_URL = 'https://feeds.example.com/show.xml';
const AUDIO = 'https://media.example.com/1.mp3';
const GUID = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
const LOWER_LEGACY = 'https://github.com/podcastindex-org/podcast-namespace/blob/main/docs/1.0.md';

/** A feed declaring the podcast namespace as `uri`, under prefix `p`, with a show value block and guid. */
const feed = (uri: string, p = 'podcast', item = '') => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:${p}="${uri}"><channel><title>The Show</title>
<${p}:guid>${GUID}</${p}:guid>
<${p}:value type="lightning" method="keysend"><${p}:valueRecipient name="Host" type="lnaddress" address="host@pay.example.com" split="100"/></${p}:value>
<item><title>One</title><guid>ep-1</guid><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/>${item}</item>
</channel></rss>`;

const lenient = (xml: string) => parseFeed(xml, FEED_URL).show;
const strict = (xml: string) => paymentDetails(xml, { guid: 'ep-1', audioUrl: AUDIO });
const strictAddresses = (xml: string) => { const r = strict(xml); return r.found ? r.value?.recipients.map((x) => x.address) : r.reason; };

describe('the podcast namespace', () => {
  it('is the current address and the GitHub address the spec gave first, exactly', () => {
    expect(PODCAST_NAMESPACES[0]).toBe(PODCAST_NS);
    for (const uri of [PODCAST_NS, LEGACY_PODCAST_NS, LOWER_LEGACY]) expect(isPodcastNamespace(uri), uri).toBe(true);
    for (const uri of [`${PODCAST_NS}/`, PODCAST_NS.toUpperCase(), LEGACY_PODCAST_NS.toUpperCase(), 'https://github.com/Podcastindex-org/podcast-namespace', 'https://example.com/ns', '', null, undefined]) {
      expect(isPodcastNamespace(uri), String(uri)).toBe(false);
    }
  });

  it('the library reads from the same list', () => {
    expect(NS.podcast).toBe(PODCAST_NAMESPACES);
  });

  it('a feed on the GitHub address: the show page and Boost both read its value block and guid', () => {
    for (const uri of [LEGACY_PODCAST_NS, LOWER_LEGACY]) {
      const xml = feed(uri);
      expect(lenient(xml).value?.recipients.map((r) => r.address), uri).toEqual(['host@pay.example.com']);
      expect(lenient(xml).podcastGuid, uri).toBe(GUID);
      expect(strictAddresses(xml), uri).toEqual(['host@pay.example.com']);
      const read = readPaymentFeed({ xml, finalUrl: FEED_URL });
      expect(typeof read === 'string' ? read : read.feedGuid, uri).toBe(GUID);
    }
  });

  it('an episode’s own block on the GitHub address is the one Boost pays', () => {
    const own = '<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="100"/></podcast:value>';
    expect(strictAddresses(feed(LEGACY_PODCAST_NS, 'podcast', own))).toEqual(['guest@pay.example.com']);
  });

  it('the show page and Boost agree on every declaration, under podcast: or any other prefix', () => {
    // `podcast:` too: the library's fallback for a literal `podcast:` prefix (bound to anything)
    // must not count a value block Boost wouldn't pay.
    const declarations = [PODCAST_NS, LEGACY_PODCAST_NS, LOWER_LEGACY, `${PODCAST_NS}/`, PODCAST_NS.toUpperCase(), LEGACY_PODCAST_NS.toUpperCase(), LEGACY_PODCAST_NS.replace('main', 'master'), 'https://example.com/ns'];
    for (const prefix of ['podcast', 'pc']) {
      for (const uri of declarations) {
        const xml = feed(uri, prefix);
        const page = lenient(xml).value?.recipients.map((r) => r.address);
        const boost = strictAddresses(xml);
        expect(page, `${prefix} ${uri}`).toEqual(isPodcastNamespace(uri) ? ['host@pay.example.com'] : undefined);
        expect(boost, `${prefix} ${uri}`).toEqual(page);
      }
    }
  });

  it('a recipient whose literal podcast: prefix is bound to another namespace counts on neither side', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:old="${LEGACY_PODCAST_NS}"><channel><title>Mixed</title>
<old:value type="lightning" method="keysend">${REC('old', 'Real')}<podcast:valueRecipient xmlns:podcast="https://example.com/other" name="Stray" type="lnaddress" address="stray@pay.example.com" split="50"/></old:value>
<item><title>One</title><guid>ep-1</guid><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/></item></channel></rss>`;
    expect(lenient(xml).value?.recipients.map((r) => r.address)).toEqual(['real@pay.example.com']);
    expect(strictAddresses(xml)).toEqual(['real@pay.example.com']);
  });

  it('a publisher’s no to comments is still read leniently: another prefix, the namespace in other case', () => {
    // Not payment details: read as the library always has, so a refresh can't drop the opt-out.
    for (const uri of [PODCAST_NS.toUpperCase(), LEGACY_PODCAST_NS.toUpperCase(), PODCAST_NS, LEGACY_PODCAST_NS]) {
      const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:pc="${uri}"><channel><title>Quiet</title><pc:socialInteract protocol="disabled"/>
<item><title>One</title><guid>ep-1</guid><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/></item></channel></rss>`;
      expect(lenient(xml).commentsOff, uri).toBe(true);
    }
  });

  it('a block under each address at once is two blocks: Boost pays nothing', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="${PODCAST_NS}" xmlns:old="${LEGACY_PODCAST_NS}"><channel><title>Two</title>
<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="A" type="lnaddress" address="a@pay.example.com" split="100"/></podcast:value>
<old:value type="lightning" method="keysend"><old:valueRecipient name="B" type="lnaddress" address="b@pay.example.com" split="100"/></old:value>
<item><title>One</title><guid>ep-1</guid><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/></item></channel></rss>`;
    expect(strict(xml)).toEqual({ found: false, reason: 'several-blocks' });
  });
});
