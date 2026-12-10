import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFeed, type ParsedFeed } from '../src/lib/feed/parse.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { KEEP_BROWSED, Library } from '../src/lib/library/library.svelte.ts';
import type { Episode } from '../src/lib/types.ts';

const FEED = `<rss version="2.0"><channel><title>Show</title><item><title>One</title><guid>1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;

it('subscribing from a show page saves its episodes (reactive state cannot be stored as it is)', async () => {
  const kv = memoryKV(); // copies as IndexedDB does, and throws on what it cannot copy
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

describe('long sessions', () => {
  afterEach(() => { vi.useRealTimers(); });
  const feed = (key: string): ParsedFeed => parseFeed(FEED.replace('Show', key), key);
  const make = (kv = memoryKV()) => new Library(kv, async (key) => feed(key));
  const first = (lib: Library, key: string): Episode => lib.episodes[key]![0]!;

  it('keep the episodes of the last few shows looked at, and of every subscribed one', async () => {
    const lib = make();
    await lib.subscribe(feed('https://example.com/mine'));
    for (let i = 0; i < 12; i++) await lib.openShow(`https://example.com/${i}`);
    expect(Object.keys(lib.episodes)).toHaveLength(KEEP_BROWSED + 1);
    expect(lib.episodes['https://example.com/mine']).toHaveLength(1);
    expect(lib.episodes['https://example.com/11']).toHaveLength(1);
    expect(lib.show('https://example.com/0')!.title).toBe('https://example.com/0'); // for Up next, its name stays
    // Looking at one again keeps it.
    await lib.openShow('https://example.com/7');
    await lib.openShow('https://example.com/new');
    expect(lib.episodes['https://example.com/7']).toBeDefined();
    expect(lib.episodes['https://example.com/8']).toBeUndefined();
  });

  it('an episode started from a show since dropped stays under Continue listening', async () => {
    const lib = make();
    await lib.openShow('https://example.com/a');
    lib.updateProgress(first(lib, 'https://example.com/a'), 100, 1000);
    for (let i = 0; i < 12; i++) await lib.openShow(`https://example.com/${i}`);
    expect(lib.episodes['https://example.com/a']).toBeUndefined();
    expect(lib.continueListening.map((e) => e.title)).toEqual(['One']);
  });

  it('a refresh saves the list of shows once, not once a show', async () => {
    const kv = memoryKV();
    const lib = make(kv);
    for (let i = 0; i < 6; i++) await lib.subscribe(feed(`https://example.com/${i}`));
    const set = vi.spyOn(kv, 'set');
    await lib.refreshAll();
    expect(set.mock.calls.filter(([key]) => key === 'shows')).toHaveLength(1);
    expect(set.mock.calls.filter(([key]) => key.startsWith('episodes:'))).toHaveLength(6);
  });

  it('a show unsubscribed while it refreshes does not come back', async () => {
    const kv = memoryKV();
    let release = () => {};
    const lib = new Library(kv, async (key) => { await new Promise<void>((r) => { release = r; }); return feed(key); });
    await lib.subscribe(feed('https://example.com/a'));
    const refreshing = lib.refreshAll();
    await lib.unsubscribe('https://example.com/a');
    release();
    expect(await refreshing).toEqual({ failed: [] });
    expect(lib.isSubscribed('https://example.com/a')).toBe(false);
    expect(await kv.get('episodes:https://example.com/a')).toBeUndefined();
  });

  it('listening saves that episode’s progress only', async () => {
    vi.useFakeTimers();
    const kv = memoryKV();
    const lib = make(kv);
    const parsed = feed('https://example.com/a');
    const [one] = parsed.episodes;
    const change = vi.spyOn(kv, 'change');
    for (let i = 0; i < 50; i++) lib.progress[`other-${i}`] = { position: 1, duration: 2, played: false, updatedAt: Date.now() };
    lib.updateProgress(one!, 100, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(change.mock.calls.map(([save]) => Object.keys(save))).toEqual([[`progress:${one!.id}`]]);
    const again = make(kv);
    await again.load();
    expect(again.progress[one!.id]!.position).toBe(100);
  });

  it('progress saved by an earlier version is carried over, and what nothing needs is dropped', async () => {
    const kv = memoryKV();
    const parsed = feed('https://example.com/a');
    await make(kv).subscribe(parsed);
    const id = parsed.episodes[0]!.id;
    const old = Date.now() - 400 * 86_400_000;
    await kv.set('progress', { [id]: { position: 50, duration: 100, played: false, updatedAt: old }, recent: { position: 5, duration: 9, played: true, updatedAt: Date.now() }, gone: { position: 5, duration: 9, played: true, updatedAt: old } });
    for (let start = 0; start < 2; start++) {
      const lib = make(kv);
      await lib.load();
      expect(Object.keys(lib.progress).sort()).toEqual([id, 'recent'].sort());
      expect(lib.progress[id]!.position).toBe(50);
    }
    expect(await kv.get('progress')).toBeUndefined();
    expect(Object.keys(await kv.list('progress:')).sort()).toEqual([id, 'recent'].sort());
  });
});
