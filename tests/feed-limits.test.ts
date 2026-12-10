import { describe, expect, it } from 'vitest';
import { MAX_EPISODES, parseFeed, trimFeed } from '../src/lib/feed/parse.ts';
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
