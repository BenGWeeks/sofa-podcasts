import { describe, expect, it } from 'vitest';
import type { KV } from '../src/lib/kv.ts';
import { parseFeed, type ParsedFeed } from '../src/lib/feed/parse.ts';
import { Library } from '../src/lib/library/library.svelte.ts';

const FEED = `<rss version="2.0"><channel><title>Show</title><item><title>One</title><guid>1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;

it('subscribing from a show page saves its episodes (reactive state cannot be stored as it is)', async () => {
  const saved = new Map<string, unknown>();
  // Copies as IndexedDB does, and throws on what it cannot copy.
  const kv = { get: async (k: string) => saved.get(k), set: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); }, del: async (k: string) => { saved.delete(k); } } as unknown as KV;
  let parsed = $state<ParsedFeed>(parseFeed(FEED, 'https://example.com/feed'));
  await new Library(kv, async () => parsed).subscribe(parsed);
  const again = new Library(kv);
  await again.load();
  expect(again.episodes[parsed.show.key]).toHaveLength(1);
});

describe('search results', () => {
  it('list a show once, however often the directory does', async () => {
    const { fromItunes } = await import('../server/discovery.ts');
    const r = { feedUrl: 'https://example.com/f', collectionName: 'Show' };
    expect(fromItunes({ results: [r, { ...r, collectionId: 5 }] })).toHaveLength(1);
  });
});
