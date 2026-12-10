import { effectiveValue, VALUE_FORMAT } from '../src/lib/value.ts';
import { describe, expect, it } from 'vitest';
import { chapterAt, parseChapters, tocChapters } from '../src/lib/feed/chapters.ts';
import { parseOpml, toOpml } from '../src/lib/feed/opml.ts';
import { parseDuration, parseFeed } from '../src/lib/feed/parse.ts';
import { cueAt, groupCues, parseJsonTranscript, parseTimedText, parseTranscript, pickTranscript } from '../src/lib/feed/transcript.ts';

const NODE = `02${'a'.repeat(64)}`;
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>The Example Hour</title>
  <link>https://example.com/</link>
  <description>A show &lt;b&gt;about&lt;/b&gt; examples.</description>
  <itunes:author>Example Host</itunes:author>
  <itunes:image href="https://example.com/art.jpg"/>
  <podcast:guid>917393e3-1b1e-5cef-ace4-edaa54e1f810</podcast:guid>
  <podcast:medium>podcast</podcast:medium>
  <podcast:value type="lightning" method="keysend" suggested="0.00000005">
    <podcast:valueRecipient name="Host" type="node" address="${NODE}" split="95"/>
    <podcast:valueRecipient name="Bad" type="node" address="nope" split="5"/>
  </podcast:value>
  <item>
    <title>Episode Two</title>
    <guid isPermaLink="false">ep-2</guid>
    <pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate>
    <enclosure url="https://cdn.example.com/ep2.mp3" type="audio/mpeg" length="123"/>
    <itunes:duration>1:02:03</itunes:duration>
    <content:encoded><![CDATA[<p>Show notes with <a href="x">a link</a>.</p><p>Second para</p>]]></content:encoded>
    <podcast:chapters url="https://example.com/ep2.json" type="application/json+chapters"/>
    <podcast:transcript url="https://example.com/ep2.vtt" type="text/vtt" language="en"/>
    <podcast:transcript url="https://example.com/ep2.html" type="text/html"/>
    <podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Guest" type="node" address="${NODE}" split="50"/>
    </podcast:value>
    <itunes:season>2</itunes:season><itunes:episode>7</itunes:episode>
  </item>
  <item>
    <title>Episode One (video)</title>
    <pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate>
    <enclosure url="https://cdn.example.com/ep1.mp4" type="video/mp4"/>
    <itunes:duration>2723</itunes:duration>
    <description>Plain notes</description>
  </item>
  <item><title>No enclosure</title></item>
  <item><title>Script link</title><enclosure url="javascript:alert(1)" type="audio/mpeg"/></item>
</channel></rss>`;

describe('an episode block with no usable recipient', () => {
  // A guest's node with a routing key but no account value: it can't be paid as written.
  const feed = (episodeValue: string) => `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>
    <podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Host" type="lnaddress" address="host@pay.example.com" split="100"/></podcast:value>
    <item><title>Guest</title><guid>g</guid><enclosure url="https://example.com/g.mp3" type="audio/mpeg"/>${episodeValue}</item>
    <item><title>Plain</title><guid>p</guid><enclosure url="https://example.com/p.mp3" type="audio/mpeg"/></item></channel></rss>`;
  const guest = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;

  it('is kept as unusable, not dropped: the show’s recipients never stand in for it', () => {
    const { show, episodes } = parseFeed(feed(guest), 'https://example.com/feed.xml');
    const g = episodes.find((e) => e.guid === 'g')!;
    expect(g.value).toMatchObject({ unusable: true, recipients: [] });
    expect(effectiveValue(show.value, g.value)).toBe(g.value);
    expect(effectiveValue(show.value, g.value)?.recipients).toEqual([]);
  });

  it('an episode with no block of its own still takes the show’s', () => {
    const { show, episodes } = parseFeed(feed(guest), 'https://example.com/feed.xml');
    const p = episodes.find((e) => e.guid === 'p')!;
    expect(p.value).toBeUndefined();
    expect(effectiveValue(show.value, p.value)?.recipients.map((r) => r.name)).toEqual(['Host']);
  });

  it('any episode block is its own, whatever its type or method: one with no type, or another kind, that can’t be paid stops it', () => {
    const untyped = `<podcast:value method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" split="100"/></podcast:value>`;
    const other = `<podcast:value type="hive" method="direct"><podcast:valueRecipient name="Guest" address="guest" split="100"/></podcast:value>`;
    const bare = `<podcast:value/>`;
    for (const block of [untyped, other, bare]) {
      const { show, episodes } = parseFeed(feed(block), 'https://example.com/feed.xml');
      const g = episodes.find((e) => e.guid === 'g')!;
      expect(g.value).toMatchObject({ unusable: true, recipients: [] });
      expect(effectiveValue(show.value, g.value)?.recipients).toEqual([]);
    }
  });

  it('a usable block after the unusable one is used', () => {
    const both = guest + `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="100"/></podcast:value>`;
    const g = parseFeed(feed(both), 'https://example.com/feed.xml').episodes.find((e) => e.guid === 'g')!;
    expect(g.value?.unusable).toBeUndefined();
    expect(g.value?.recipients.map((r) => r.address)).toEqual(['guest@pay.example.com']);
  });
});

describe('parseFeed', () => {
  const { show, episodes } = parseFeed(FEED, 'https://example.com/feed.xml');

  it('reads the show', () => {
    expect(show).toMatchObject({ key: 'https://example.com/feed.xml', title: 'The Example Hour', author: 'Example Host', image: 'https://example.com/art.jpg', podcastGuid: '917393e3-1b1e-5cef-ace4-edaa54e1f810', medium: 'podcast' });
    expect(show.description).toBe('A show about examples.');
    expect(show.value?.recipients.map((r) => r.name)).toEqual(['Host']);
    expect(show.value?.suggested).toBe(0.00000005);
    expect(show.value?.format).toBe(VALUE_FORMAT); // read by this version: a wallet may pay it as it is
  });

  it('reads episodes, newest first, skipping unplayable ones', () => {
    expect(episodes.map((e) => e.title)).toEqual(['Episode Two', 'Episode One (video)']);
    const [two, one] = episodes as [typeof episodes[0], typeof episodes[0]];
    expect(two).toMatchObject({ guid: 'ep-2', duration: 3723, chaptersUrl: 'https://example.com/ep2.json', season: 2, episode: 7, isVideo: false, image: 'https://example.com/art.jpg' });
    expect(two.description).toContain('Show notes with a link.');
    expect(two.description).not.toContain('<');
    expect(two.transcripts.map((t) => t.type)).toEqual(['text/vtt', 'text/html']);
    expect(two.value?.recipients[0]!.name).toBe('Guest');
    expect(one.isVideo).toBe(true);
    expect(one.guid).toBe('https://cdn.example.com/ep1.mp4');
  });

  it('copes with undeclared namespace prefixes', () => {
    const sloppy = FEED.replace(' xmlns:podcast="https://podcastindex.org/namespace/1.0"', '');
    const parsed = parseFeed(sloppy, 'https://example.com/feed.xml');
    expect(parsed.show.title).toBe('The Example Hour');
    expect(parsed.episodes.length).toBeGreaterThan(0);
  });

  it('rejects things that are not feeds', () => {
    expect(() => parseFeed('<html><body>hi</body></html>', 'https://example.com')).toThrow();
  });

  it('parses durations', () => {
    expect(parseDuration('1:02:03')).toBe(3723);
    expect(parseDuration('62:03')).toBe(3723);
    expect(parseDuration('3723.4')).toBe(3723);
    expect(parseDuration('')).toBe(0);
    expect(parseDuration('a:b')).toBe(0);
  });
});

describe('OPML', () => {
  it('round-trips subscriptions and drops duplicates', () => {
    const opml = `<?xml version="1.0"?><opml version="1.0"><body><outline text="feeds">
      <outline type="rss" text="One" xmlUrl="https://a.example/feed"/>
      <outline type="rss" title="Two" xmlurl="https://b.example/rss"/>
      <outline type="rss" text="Dup" xmlUrl="https://a.example/feed"/>
      <outline type="rss" text="Bad" xmlUrl="ftp://c.example/feed"/>
    </outline></body></opml>`;
    const feeds = parseOpml(opml);
    expect(feeds).toEqual([{ title: 'One', feedUrl: 'https://a.example/feed' }, { title: 'Two', feedUrl: 'https://b.example/rss' }]);
    expect(parseOpml(toOpml(feeds))).toEqual(feeds);
  });
});

describe('chapters', () => {
  const chapters = parseChapters({ version: '1.2.0', chapters: [
    { startTime: 60, title: 'Second', img: 'https://example.com/2.jpg' },
    { startTime: 0, title: 'Intro' },
    { startTime: 90, title: 'Art only', toc: false, img: 'javascript:x' },
    { startTime: 'x', title: 'Bad' },
  ] });

  it('sorts, keeps art and drops bad entries', () => {
    expect(chapters.map((c) => c.title)).toEqual(['Intro', 'Second', 'Art only']);
    expect(chapters[1]!.img).toBe('https://example.com/2.jpg');
    expect(chapters[2]!.img).toBeUndefined();
    expect(tocChapters(chapters).map((c) => c.index)).toEqual([0, 1]);
  });

  it('finds the current chapter', () => {
    expect(chapterAt(chapters, 0)).toBe(0);
    expect(chapterAt(chapters, 75)).toBe(1);
    expect(chapterAt(chapters, 1000)).toBe(2);
    expect(chapterAt([], 10)).toBe(-1);
  });
});

describe('transcripts', () => {
  it('reads WebVTT with speakers', () => {
    const cues = parseTimedText('WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.500\n<v Alice>Hello there.\n\n00:00:04.000 --> 00:00:06.000 align:start\nSecond &amp; line');
    expect(cues).toEqual([{ start: 1, end: 3.5, text: 'Hello there.', speaker: 'Alice' }, { start: 4, end: 6, text: 'Second & line' }]);
  });

  it('reads SRT', () => {
    expect(parseTimedText('1\n00:00:01,500 --> 00:00:02,000\nHi\n\n2\n01:00:00,000 --> 01:00:01,000\nLater')[1]!.start).toBe(3600);
  });

  it('reads JSON and groups words into lines', () => {
    const words = parseJsonTranscript({ segments: ['Hello', 'there,', 'friend.', 'Next', 'bit'].map((body, i) => ({ startTime: i, endTime: i + 0.9, body, speaker: 'A' })) });
    const lines = groupCues(words, 20);
    expect(lines.map((l) => l.text)).toEqual(['Hello there, friend.', 'Next bit']);
  });

  it('picks a timed format and finds the current line', () => {
    expect(pickTranscript([{ url: 'h', type: 'text/html' }, { url: 'v', type: 'text/vtt' }, { url: 'j', type: 'application/json' }])?.url).toBe('j');
    expect(pickTranscript([{ url: 'h', type: 'text/html' }])).toBeUndefined();
    const cues = parseTranscript('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA.\n\n00:00:05.000 --> 00:00:06.000\nB.', 'text/vtt');
    expect(cueAt(cues, 0)).toBe(-1);
    expect(cueAt(cues, 3)).toBe(0);
    expect(cueAt(cues, 5.5)).toBe(1);
  });
});
