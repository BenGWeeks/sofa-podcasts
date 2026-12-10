import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFeed, type ParsedFeed } from '../src/lib/feed/parse.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { KEEP_STARTED } from '../src/lib/library/core.ts';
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
    const set = vi.spyOn(kv, 'set'), change = vi.spyOn(kv, 'change');
    await lib.refreshAll();
    const saved = [...set.mock.calls.map(([key]) => key), ...change.mock.calls.flatMap(([save]) => Object.keys(save))];
    expect(saved.filter((key) => key === 'shows')).toHaveLength(1);
    expect(saved.filter((key) => key.startsWith('episodes:'))).toHaveLength(6);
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

  it('a part-heard episode stays when its feed drops it, subscribed or not, with the last details the feed gave', async () => {
    for (const subscribed of [true, false]) {
      const kv = memoryKV();
      let items = one('old', 'https://cdn.example/old.mp3?t=1') + one('x', 'https://cdn.example/x.mp3');
      const load = async (key: string) => feedOf(key, items);
      const lib = new Library(kv, load);
      if (subscribed) await lib.subscribe(feedOf(A, items)); else await lib.openShow(A);
      lib.updateProgress(lib.episodes[A]![0]!, 1200, 3600);
      const look = () => (subscribed ? lib.refreshAll() : lib.openShow(A));
      items = one('old', 'https://cdn.example/old.mp3?t=2') + one('y', 'https://cdn.example/y.mp3');
      await look();
      items = one('z', 'https://cdn.example/z.mp3');
      await look();
      const again = new Library(kv, load);
      await again.load();
      for (const l of [lib, again]) {
        expect(l.continueListening.map((e) => [e.guid, e.enclosure.url, l.progress[e.id]!.position])).toEqual([['old', 'https://cdn.example/old.mp3?t=2', 1200]]);
        expect(l.show(A)!.title).toBe('Show');
      }
    }
  });

  it('what an earlier version saved without details gets them at the next start', async () => {
    const kv = memoryKV(), { show, episodes } = feedOf(A);
    await kv.change({ shows: { [A]: show }, [`episodes:${A}`]: episodes, [`progress:${episodes[0]!.id}`]: { position: 100, duration: 1000, played: false, updatedAt: Date.now() } });
    const lib = new Library(kv, async (key) => feedOf(key, one('new', `${key}/new.mp3`)));
    await lib.load();
    await lib.refreshAll();
    expect(lib.continueListening.map((e) => e.guid)).toEqual(['1']);
  });

  it('another id is another episode, even with the same audio address: today’s bulletin is not played because yesterday’s was', async () => {
    let items = one('monday', 'https://cdn.example/latest.mp3');
    const lib = new Library(memoryKV(), async (key) => feedOf(key, items));
    await lib.subscribe(feedOf(A, items));
    const monday = lib.episodes[A]![0]!;
    lib.markPlayed(monday, true);
    lib.addToQueue(monday);
    items = one('tuesday', 'https://cdn.example/latest.mp3');
    await lib.refreshAll();
    const tuesday = lib.episodes[A]![0]!;
    expect(lib.progress[tuesday.id]).toBeUndefined();
    expect(lib.isQueued(tuesday.id)).toBe(false);
    expect(lib.progress[monday.id]!.played).toBe(true);
  });

  it('a new list is saved together with what is kept of the episodes that left it, or not at all', async () => {
    const kv = memoryKV();
    let items = one('1', `${A}/1.mp3`);
    const lib = new Library(kv, async (key) => feedOf(key, items));
    await lib.subscribe(feedOf(A, items));
    lib.updateProgress(lib.episodes[A]![0]!, 100, 1000);
    items = one('2', `${A}/2.mp3`);
    const change = vi.spyOn(kv, 'change').mockRejectedValueOnce(new Error('disk full'));
    expect((await lib.refreshAll()).failed).toEqual(['Show']);
    expect(change).toHaveBeenCalledTimes(1);
    expect(Object.keys(change.mock.calls[0]![0]).map((k) => k.split(':')[0]).sort()).toEqual(['episodes', 'progress', 'started']);
    expect((await kv.get<Episode[]>(`episodes:${A}`))!.map((e) => e.guid)).toEqual(['1']);
    await lib.refreshAll();
    const again = new Library(kv);
    await again.load();
    expect(again.episodes[A]!.map((e) => e.guid)).toEqual(['2']);
    expect(again.continueListening.map((e) => e.guid)).toEqual(['1']);
  });

  it('a feed being fetched is not fetched again by whoever asks meanwhile', async () => {
    let release = () => {};
    const load = vi.fn(async (key: string) => { await new Promise<void>((r) => { release = r; }); return feedOf(key); });
    const lib = new Library(memoryKV(), load);
    await lib.subscribe(feedOf(A));
    const both = Promise.all([lib.refreshAll(), lib.openShow(A)]);
    expect(load).toHaveBeenCalledTimes(1);
    release();
    await both;
    const later = lib.openShow(A);
    expect(load).toHaveBeenCalledTimes(2);
    release();
    await later;
  });
});
