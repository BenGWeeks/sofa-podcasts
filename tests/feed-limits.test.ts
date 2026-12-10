import { describe, expect, it } from 'vitest';
import { MAX_EPISODES, parseFeed, trimFeed } from '../src/lib/feed/parse.ts';
import { declareMissingPrefixes } from '../src/lib/feed/xml.ts';
import { MAX_CUES, parseTranscript } from '../src/lib/feed/transcript.ts';

const item = (n: number, notes = 2000) => `<item><title>Episode ${n}</title><guid>${n}</guid><pubDate>${new Date(Date.UTC(2020, 0, n)).toUTCString()}</pubDate><description>${'x'.repeat(notes)}</description><enclosure url="https://example.com/${n}.mp3" type="audio/mpeg" length="1"/></item>`;
const feed = (items: string[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Long</title>${items.join('\n')}</channel></rss>`;
const numbers = Array.from({ length: 1000 }, (_, i) => i + 1);

describe('very large feeds', () => {
  it('a small feed is left alone', () => {
    const xml = feed([item(1)]);
    expect(trimFeed(xml)).toBe(xml);
  });

  it.each([['newest first', [...numbers].reverse()], ['oldest first', numbers]])('keeps the newest episodes, whole (%s)', (_name, order) => {
    const trimmed = trimFeed(feed(order.map((n) => item(n))), 1_000_000);
    expect(trimmed.length).toBeLessThanOrEqual(1_000_100);
    const { show, episodes } = parseFeed(trimmed, 'https://example.com/feed');
    expect(show.title).toBe('Long');
    expect(episodes).toHaveLength(MAX_EPISODES);
    expect(episodes[0]!.title).toBe('Episode 1000');
  });

  it('cuts in the right place whatever the language: “İ” is longer in lower case', () => {
    const order = [...numbers].reverse();
    const trimmed = trimFeed(feed(order.map((n) => item(n).replace('Episode', 'İstanbul'))).replace('Long', 'İ'.repeat(2000)), 1_000_000);
    expect(trimmed.length).toBeLessThanOrEqual(1_000_100);
    const { episodes } = parseFeed(trimmed, 'https://example.com/feed');
    expect(episodes).toHaveLength(MAX_EPISODES);
    expect(episodes[0]!.title).toBe('İstanbul 1000');
  });

  it('an old trailer pinned to the top does not hide the newest episodes', () => {
    const { episodes } = parseFeed(trimFeed(feed([item(1), ...[...numbers].reverse().slice(0, -1)].map((n) => (typeof n === 'number' ? item(n) : n))), 1_000_000), 'https://example.com/feed');
    expect(episodes[0]!.title).toBe('Episode 1000');
  });

  it('a feed with more made-up prefixes than any real one has is not worked through', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `<p${i}:a/>`).join('');
    const fixed = declareMissingPrefixes(`<rss>${many}</rss>`);
    expect(fixed.match(/xmlns:/g)!.length).toBeLessThanOrEqual(40);
    expect(declareMissingPrefixes('<rss xmlns:a="u"><a:x/><itunes:y/></rss>')).toBe('<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:a="u"><a:x/><itunes:y/></rss>');
  });

  it('notes and comments that mention <item> are not episodes', () => {
    const one = (n: number) => `<item><title>Episode ${n}</title><guid>${n}</guid><description><![CDATA[About <item> and </item> tags]]></description><!-- <item> --><enclosure url="https://example.com/${n}.mp3"/></item>`;
    const days = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const order of [[...days].reverse(), days]) {
      const whole = `<rss version="2.0"><channel><title>Show</title>${order.map((n) => one(n).replace('<guid>', `<pubDate>${new Date(n * 86_400_000).toUTCString()}</pubDate><guid>`)).join('')}</channel></rss>`;
      // Wherever the limit lands, what is left is XML with whole episodes, the newest first.
      for (let max = 400; max < 1200; max += 7) {
        const doc = new DOMParser().parseFromString(trimFeed(whole, max), 'application/xml');
        expect(doc.querySelector('parsererror'), `${order.join()} at ${max}`).toBeNull();
        const titles = Array.from(doc.querySelectorAll('item > title'), (t) => t.textContent);
        expect(titles).toContain('Episode 8');
        expect(doc.querySelectorAll('item > enclosure')).toHaveLength(titles.length);
      }
    }
    const started = Date.now();
    expect(() => trimFeed('<![CDATA['.repeat(700_000))).toThrow(); // never closed: not searched over and over
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses what cannot be cut to whole episodes', () => {
    expect(() => trimFeed('x'.repeat(2000), 1000)).toThrow(/too big/);
    expect(() => trimFeed(feed([item(1, 5000)]), 1000)).toThrow(/too big/);
  });

  it('limits titles, ids and addresses', () => {
    const long = 'y'.repeat(10_000);
    const { show, episodes } = parseFeed(`<rss><channel><title>${long}</title><item><title>${long}</title><guid>${long}</guid><link>https://example.com/${long}</link><enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item></channel></rss>`, 'https://example.com/feed');
    expect(show.title).toHaveLength(300);
    expect(episodes[0]!.title).toHaveLength(300);
    expect(episodes[0]!.guid).toHaveLength(1000);
    expect(episodes[0]!.link).toBe('');
  });

  it('limits transcripts', () => {
    const segments = Array.from({ length: MAX_CUES + 10 }, (_, i) => ({ startTime: i * 10, endTime: i * 10 + 1, body: 'word' }));
    expect(parseTranscript(JSON.stringify({ segments }), 'application/json')).toHaveLength(MAX_CUES);
  });
});
