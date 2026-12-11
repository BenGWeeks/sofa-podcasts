import { describe, expect, it } from 'vitest';
import { dequeue, enqueue, formatClock, formatDuration, inProgress, isFinished, moveInQueue, newEpisodes, recordProgress, resumePosition, setPlayed } from '../src/lib/library/core.ts';
import type { Episode, Progress } from '../src/lib/types.ts';

const ep = (id: string, pubDate: number, showKey = 's1'): Episode => ({
  id, showKey, guid: id, title: id, description: '', pubDate, duration: 3600,
  enclosure: { url: `https://example.com/${id}.mp3`, type: 'audio/mpeg', length: 0 }, image: '', link: '', transcripts: [], isVideo: false,
});

describe('progress', () => {
  it('marks an episode played near the end', () => {
    expect(isFinished(3580, 3600)).toBe(true);
    expect(isFinished(3000, 3600)).toBe(false);
    expect(isFinished(10, 0)).toBe(false);
    expect(recordProgress(undefined, 3590, 3600, 1).played).toBe(true);
  });

  it('stays played once played, until marked unplayed', () => {
    const p = recordProgress({ position: 3599, duration: 3600, played: true, updatedAt: 0 }, 100, 3600, 1);
    expect(p.played).toBe(true);
    expect(setPlayed(p, false, 2)).toEqual({ position: 0, duration: 3600, played: false, updatedAt: 2 });
  });

  it('resumes a little before where it stopped', () => {
    expect(resumePosition(undefined)).toBe(0);
    expect(resumePosition({ position: 600, duration: 3600, played: false, updatedAt: 0 })).toBe(597);
    expect(resumePosition({ position: 5, duration: 3600, played: false, updatedAt: 0 })).toBe(0);
    // Heard before and started again: it resumes. Finished, or marked played: from the start.
    expect(resumePosition({ position: 600, duration: 3600, played: true, updatedAt: 0 })).toBe(597);
    expect(resumePosition({ position: 3590, duration: 3600, played: true, updatedAt: 0 })).toBe(0);
    expect(resumePosition(setPlayed({ position: 600, duration: 3600, played: false, updatedAt: 0 }, true, 1))).toBe(0);
  });
});

describe('lists', () => {
  const now = Date.UTC(2026, 11, 9);
  const day = 86_400_000;
  const episodes = { s1: [ep('a', now - day), ep('b', now - 3 * day), ep('old', now - 60 * day)], s2: [ep('c', now - 2 * day, 's2')], gone: [ep('x', now)] };

  it('new episodes: subscribed, recent, unplayed, newest first', () => {
    const progress: Record<string, Progress> = { b: { position: 0, duration: 0, played: true, updatedAt: 0 } };
    expect(newEpisodes(episodes, ['s1', 's2'], progress, { now }).map((e) => e.id)).toEqual(['a', 'c']);
  });

  it('continue listening: started and unfinished, latest first', () => {
    const index = new Map(Object.values(episodes).flat().map((e) => [e.id, e]));
    const progress: Record<string, Progress> = {
      a: { position: 100, duration: 3600, played: false, updatedAt: 5 },
      c: { position: 200, duration: 3600, played: false, updatedAt: 9 },
      b: { position: 3, duration: 3600, played: false, updatedAt: 10 },
      old: { position: 900, duration: 3600, played: true, updatedAt: 11 },
    };
    expect(inProgress(progress, index).map((e) => e.id)).toEqual(['c', 'a']);
  });

  it('queue: add, add next, no duplicates, move, remove', () => {
    let q = enqueue([], ep('a', 0));
    q = enqueue(q, ep('b', 0));
    q = enqueue(q, ep('c', 0), 'next');
    q = enqueue(q, ep('a', 0));
    expect(q.map((e) => e.id)).toEqual(['c', 'b', 'a']);
    q = moveInQueue(q, 'a', -1);
    expect(q.map((e) => e.id)).toEqual(['c', 'a', 'b']);
    expect(moveInQueue(q, 'c', -1)).toBe(q);
    expect(dequeue(q, 'a').map((e) => e.id)).toEqual(['c', 'b']);
  });
});

describe('formatting', () => {
  it('durations and clocks', () => {
    expect(formatDuration(3723)).toBe('1 h 2 min');
    expect(formatDuration(2700)).toBe('45 min');
    expect(formatDuration(0)).toBe('');
    expect(formatClock(3723)).toBe('1:02:03');
    expect(formatClock(65)).toBe('1:05');
  });
});

describe('an id corrected by a later read (GPT’s replay: a CDATA guid an earlier version couldn’t read)', async () => {
  const { Library } = await import('../src/lib/library/library.svelte.ts');
  const { memoryKV } = await import('../src/lib/kv.ts');
  const { parseFeed } = await import('../src/lib/feed/parse.ts');
  const FEED = 'https://feeds.example.com/arts';
  const AUDIO = 'https://example.com/42.mp3';
  const rss = `<rss version="2.0"><channel><title>Arts & Culture</title><item><title>Forty-two</title><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/><guid><![CDATA[arts-42]]></guid></item></channel></rss>`;
  /** As the earlier version read it: no guid found, so the audio address was its id. */
  const asBefore = () => {
    const parsed = parseFeed(rss, FEED);
    parsed.episodes = parsed.episodes.map((e) => ({ ...e, guid: AUDIO, id: `${FEED}\u0001${AUDIO}` }));
    return parsed;
  };

  it('progress at 180 s, Up next and Continue listening move to the new id: nothing lost, nothing twice, after a restart too', async () => {
    const kv = memoryKV();
    let read = asBefore;
    const library = new Library(kv, async () => read());
    await library.load();
    const old = (await library.openShow(FEED)).episodes[0]!;
    expect(old.id).toBe(`${FEED}\u0001${AUDIO}`);
    library.addToQueue(old);
    library.updateProgress(old, 180, 600);
    await library.flush();
    // The same feed, read now: its guid is found.
    read = () => parseFeed(rss, FEED);
    const now = (await library.openShow(FEED)).episodes[0]!;
    expect(now.id).toBe(`${FEED}\u0001arts-42`);
    expect(library.progress[now.id]?.position).toBe(180);
    expect(library.progress[old.id]).toBeUndefined();
    expect(library.queue.map((e) => e.id)).toEqual([now.id]);
    expect(library.isQueued(now.id)).toBe(true); // the show page offers to take it out, not to add it again
    library.addToQueue(now);
    expect(library.queue).toHaveLength(1);
    expect(library.continueListening.map((e) => e.id)).toEqual([now.id]);
    await library.flush();
    const again = new Library(kv, async () => read());
    await again.load();
    expect(again.progress[now.id]?.position).toBe(180);
    expect(again.progress[old.id]).toBeUndefined();
    expect(again.queue.map((e) => e.id)).toEqual([now.id]);
    expect(again.continueListening.map((e) => e.id)).toEqual([now.id]);
  });

  it('already queued under both ids: Up next keeps one; the later progress wins', async () => {
    let read = asBefore;
    const library = new Library(memoryKV(), async () => read());
    const old = (await library.openShow(FEED)).episodes[0]!;
    library.addToQueue(old);
    library.updateProgress(old, 180, 600);
    read = () => parseFeed(rss, FEED);
    const now = parseFeed(rss, FEED).episodes[0]!;
    library.addToQueue(now); // queued again under the new id before the feed was read
    library.updateProgress(now, 30, 600);
    library.progress[now.id]!.updatedAt = library.progress[old.id]!.updatedAt - 1; // the old one is later
    await library.openShow(FEED);
    expect(library.queue.map((e) => e.id)).toEqual([now.id]);
    expect(library.progress[now.id]?.position).toBe(180);
  });
});

describe('an id corrected only when it can be told which episode it was (GPT’s cases)', async () => {
  const { Library } = await import('../src/lib/library/library.svelte.ts');
  const { memoryKV } = await import('../src/lib/kv.ts');
  const { parseFeed } = await import('../src/lib/feed/parse.ts');
  const FEED = 'https://feeds.example.com/news';
  const item = (guid: string, audio: string, day: number) => `<item><title>${guid}</title><pubDate>${new Date(Date.UTC(2026, 0, day)).toUTCString()}</pubDate><enclosure url="${audio}" type="audio/mpeg" length="1"/><guid>${guid}</guid></item>`;
  const rss = (items: string) => `<rss version="2.0"><channel><title>News</title>${items}</channel></rss>`;
  /** Read as an earlier version did: no guid found, so each episode's audio address was its id. */
  const asBefore = (xml: string) => () => {
    const parsed = parseFeed(xml, FEED);
    parsed.episodes = parsed.episodes.map((e) => ({ ...e, guid: e.enclosure.url, id: `${FEED}\u0001${e.enclosure.url}` }));
    return parsed;
  };
  const start = async (first: () => ReturnType<typeof parseFeed>) => {
    let read = first;
    const library = new Library(memoryKV(), async () => read());
    const old = (await library.openShow(FEED)).episodes[0]!;
    library.addToQueue(old);
    library.updateProgress(old, 180, 600);
    return { library, old, refresh: (next: () => ReturnType<typeof parseFeed>) => { read = next; return library.openShow(FEED); } };
  };

  it('a bulletin whose every episode is latest.mp3: Monday’s saved place moves to neither Monday nor Tuesday', async () => {
    for (const [mon, tue] of [['https://example.com/latest.mp3', 'https://example.com/latest.mp3'], ['https://example.com/latest.mp3?d=1', 'https://example.com/latest.mp3?d=2']]) {
      const { library, old, refresh } = await start(asBefore(rss(item('mon', 'https://example.com/latest.mp3?d=0', 5).replace('?d=0', mon === tue ? '' : '?d=0'))));
      await refresh(() => parseFeed(rss(item('tue', tue!, 6) + item('mon', mon!, 5)), FEED));
      for (const guid of ['mon', 'tue']) {
        expect(library.progress[`${FEED}\u0001${guid}`]).toBeUndefined();
        expect(library.isQueued(`${FEED}\u0001${guid}`)).toBe(false);
      }
      expect(library.progress[old.id]?.position).toBe(180); // kept where it was
      expect(library.queue.map((e) => e.id)).toEqual([old.id]);
    }
  });

  it('an address that expires (only its query changed): matched without the query, when only one episode is that file', async () => {
    const { library, old, refresh } = await start(asBefore(rss(item('arts-42', 'https://cdn.example.com/42.mp3?expires=1', 5))));
    expect(old.id).toBe(`${FEED}\u0001https://cdn.example.com/42.mp3?expires=1`);
    const now = (await refresh(() => parseFeed(rss(item('arts-42', 'https://cdn.example.com/42.mp3?expires=2', 5) + item('arts-41', 'https://cdn.example.com/41.mp3?expires=2', 4)), FEED))).episodes.find((e) => e.guid === 'arts-42')!;
    expect(library.progress[now.id]?.position).toBe(180);
    expect(library.progress[old.id]).toBeUndefined();
    expect(library.queue.map((e) => e.id)).toEqual([now.id]);
    library.addToQueue(now);
    expect(library.queue).toHaveLength(1); // Up next offers to take it out, never to add it twice
  });
});
