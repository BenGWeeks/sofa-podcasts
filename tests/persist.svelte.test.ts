import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFeed, type ParsedFeed } from '../src/lib/feed/parse.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { KEEP_BROWSED, KEEP_STARTED, Library } from '../src/lib/library/library.svelte.ts';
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
    expect(lib.show('https://example.com/0')).toBeUndefined(); // nothing of it is kept
    // Looking at one again keeps it.
    await lib.openShow('https://example.com/7');
    await lib.openShow('https://example.com/new');
    expect(lib.episodes['https://example.com/7']).toBeDefined();
    expect(lib.episodes['https://example.com/8']).toBeUndefined();
  });

  it('keep the name of a show while one of its episodes is in Up next, and no longer', async () => {
    const lib = make();
    await lib.openShow('https://example.com/q');
    const queued = first(lib, 'https://example.com/q');
    lib.addToQueue(queued);
    for (let i = 0; i < 12; i++) await lib.openShow(`https://example.com/${i}`);
    expect(lib.episodes['https://example.com/q']).toBeUndefined();
    expect(lib.show('https://example.com/q')!.title).toBe('https://example.com/q');
    lib.removeFromQueue(queued.id);
    await lib.openShow('https://example.com/again');
    expect(lib.show('https://example.com/q')).toBeUndefined();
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
    expect(change.mock.calls.map(([save]) => Object.keys(save))).toEqual([[`progress:${one!.id}`, `started:${one!.id}`]]);
    change.mockClear();
    lib.updateProgress(one!, 105, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(change.mock.calls.map(([save]) => Object.keys(save))).toEqual([[`progress:${one!.id}`]]); // its details only once
    const again = make(kv);
    await again.load();
    expect(again.progress[one!.id]!.position).toBe(105);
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

describe('what was listened to is not lost', () => {
  const A = 'https://example.com/a';
  const rss = (items: string) => `<rss version="2.0"><channel><title>Show</title>${items}</channel></rss>`;
  const one = (guid: string, audio: string) => `<item><title>${guid}</title><guid>${guid}</guid><enclosure url="${audio}" type="audio/mpeg" length="1"/></item>`;
  const feedOf = (key: string, items = one('1', `${key}/1.mp3`)) => parseFeed(rss(items), key);

  it('an episode played from Up next after its show was dropped is under Continue listening, with its show, also after a restart', async () => {
    const kv = memoryKV();
    const lib = new Library(kv, async (key) => feedOf(key));
    await lib.openShow(A);
    const episode = lib.episodes[A]![0]!;
    lib.addToQueue(episode);
    for (let i = 0; i < 12; i++) await lib.openShow(`https://example.com/${i}`);
    const [queued] = lib.queue;
    lib.removeFromQueue(queued!.id); // as playing it does
    lib.updateProgress(queued!, 100, 1000);
    expect(lib.continueListening.map((e) => e.id)).toEqual([episode.id]);
    await lib.flush();
    const again = new Library(kv);
    await again.load();
    expect(again.continueListening.map((e) => e.enclosure.url)).toEqual([`${A}/1.mp3`]);
    expect(again.show(A)!.title).toBe('Show');
    // Finished: its details go, its played mark stays.
    again.markPlayed(again.continueListening[0]!, true);
    await again.flush();
    expect(await kv.list('started:')).toEqual({});
    expect(Object.values(await kv.list<{ played: boolean }>('progress:')).map((p) => p.played)).toEqual([true]);
  });

  it('keeps the details of a limited number of started episodes, the latest', async () => {
    vi.useFakeTimers();
    const kv = memoryKV();
    const lib = new Library(kv, async (key) => feedOf(key));
    for (let i = 0; i < KEEP_STARTED + 5; i++) { vi.advanceTimersByTime(1000); lib.updateProgress(feedOf(`https://example.com/${i}`).episodes[0]!, 100, 1000); }
    await lib.flush();
    const kept = Object.keys(await kv.list('started:'));
    expect(kept).toHaveLength(KEEP_STARTED);
    expect(kept.some((id) => id.startsWith('https://example.com/4\u0001'))).toBe(false);
    vi.useRealTimers();
  });

  it('“played” and leaving Up next are one save', async () => {
    const kv = memoryKV();
    const lib = new Library(kv);
    const [episode] = feedOf(A).episodes;
    lib.addToQueue(episode!);
    const change = vi.spyOn(kv, 'change'), set = vi.spyOn(kv, 'set');
    lib.markPlayed(episode!, true);
    expect(change.mock.calls.map(([save]) => save)).toMatchObject([{ [`progress:${episode!.id}`]: { played: true }, queue: [] }]);
    expect(set).not.toHaveBeenCalled();
  });

  it('what could not be saved is saved later, as it is by then', async () => {
    vi.useFakeTimers();
    const kv = memoryKV();
    const lib = new Library(kv);
    const [episode] = feedOf(A).episodes;
    vi.spyOn(kv, 'change').mockRejectedValueOnce(new Error('disk full'));
    lib.addToQueue(episode!);
    await vi.advanceTimersByTimeAsync(0);
    expect(await kv.get('queue')).toBeUndefined();
    lib.progress[episode!.id] = { position: 5, duration: 9, played: false, updatedAt: 1 };
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await kv.get('queue')).toHaveLength(1);
    vi.useRealTimers();
  });

  it('an episode whose id is put right keeps its place, its progress and its turn in Up next', async () => {
    const kv = memoryKV();
    let items = one('caf\ufffd', 'https://cdn.example/1.mp3') + one('same', 'https://cdn.example/2.mp3');
    const lib = new Library(kv, async (key) => feedOf(key, items));
    await lib.subscribe(feedOf(A, items));
    const [wrong, same] = lib.episodes[A]!;
    lib.updateProgress(wrong!, 100, 1000);
    lib.updateProgress(same!, 50, 1000);
    lib.addToQueue(wrong!);
    items = one('café', 'https://cdn.example/1.mp3') + one('same', 'https://cdn.example/2.mp3');
    await lib.refreshAll();
    lib.updateProgress(wrong!, 200, 1000); // still playing, under its old id
    await lib.flush();
    for (const l of [lib, new Library(kv)]) {
      if (l !== lib) await l.load();
      expect(Object.entries(l.progress).map(([id, p]) => [id.split('\u0001')[1], p.position]).sort()).toEqual([['café', 200], ['same', 50]]);
      expect(l.queue.map((e) => e.guid)).toEqual(['café']);
    }
  });

  it('but not when the audio address fits more than one episode, or is new', async () => {
    const lib = new Library(memoryKV(), async (key) => feedOf(key, one('x', 'https://cdn.example/same.mp3') + one('y', 'https://cdn.example/same.mp3') + one('z', 'https://cdn.example/new.mp3')));
    const before = feedOf(A, one('a', 'https://cdn.example/same.mp3') + one('b', 'https://cdn.example/old.mp3'));
    await lib.subscribe(before);
    for (const e of before.episodes) lib.updateProgress(e, 100, 1000);
    await lib.refreshAll();
    expect(Object.keys(lib.progress).map((id) => id.split('\u0001')[1])).toEqual(['a', 'b']);
  });

  it('a show not subscribed to keeps its place too when its feed’s ids are put right', async () => {
    let guid = 'caf\ufffd';
    const kv = memoryKV();
    const load = async (key: string) => feedOf(key, one(guid, 'https://cdn.example/1.mp3'));
    const lib = new Library(kv, load);
    await lib.openShow(A);
    lib.updateProgress(lib.episodes[A]![0]!, 100, 1000);
    await lib.flush();
    guid = 'café';
    const again = new Library(kv, load);
    await again.load();
    await again.openShow(A);
    expect(again.continueListening.map((e) => e.guid)).toEqual(['café']);
    expect(Object.keys(await kv.list('started:')).map((id) => id.split('\u0001')[1])).toEqual(['café']);
  });
});
