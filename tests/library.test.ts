import { describe, expect, it } from 'vitest';
import { dequeue, enqueue, formatClock, formatDuration, inProgress, isFinished, moveInQueue, newEpisodes, recordProgress, resumePosition, setPlayed } from '../src/lib/library/core.ts';
import type { Episode, Progress } from '../src/lib/types.ts';
import { digest } from '../src/lib/digest.ts';
import { asEarlierVersion } from './earlier-version.ts';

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
  const rss = `<rss version="2.0"><channel><title>Arts & Culture</title><item><title>Forty-two</title><pubDate>Mon, 05 Jan 2026 06:00:00 GMT</pubDate><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/><guid><![CDATA[arts-42]]></guid></item></channel></rss>`;
  /** As the earlier version read it: no guid found, so the audio address was its id. */
  const asBefore = () => {
    const parsed = parseFeed(rss, FEED);
    parsed.episodes = parsed.episodes.map((e) => ({ ...e, guid: AUDIO, id: `${FEED}\u0001${AUDIO}` }));
    return parsed;
  };

  /** What an earlier version saved: 42 under its audio address, at 180 s and in Up next. */
  const saved = async () => {
    const kv = memoryKV();
    const before = new Library(kv, async () => asBefore());
    await before.load();
    const old = (await before.openShow(FEED)).episodes[0]!;
    expect(old.id).toBe(`${FEED}\u0001${AUDIO}`);
    before.addToQueue(old);
    before.updateProgress(old, 180, 600);
    await before.flush();
    await asEarlierVersion(kv);
    return { kv, old };
  };

  it('progress at 180 s, Up next and Continue listening move to the new id: nothing lost, nothing twice, after a restart too', async () => {
    const { kv, old } = await saved();
    // Updated: the same feed, read now, finds its guid.
    const read = () => parseFeed(rss, FEED);
    const library = new Library(kv, async () => read());
    await library.load();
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
    const { kv, old } = await saved();
    const library = new Library(kv, async () => parseFeed(rss, FEED));
    await library.load();
    const now = parseFeed(rss, FEED).episodes[0]!;
    library.addToQueue(now); // queued again under the new id before the feed was read
    library.updateProgress(now, 30, 600);
    library.progress[now.id]!.updatedAt = library.progress[old.id]!.updatedAt - 1; // the old one is later
    await library.openShow(FEED);
    expect(library.queue.map((e) => e.id)).toEqual([now.id]);
    expect(library.progress[now.id]?.position).toBe(180);
  });

  it('CodeRabbit’s case: a read too big to read whole corrects a queued copy that said no (legacy id): the corrected episode still says no, and the read says so before anyone is told of it', async () => {
    const kv = memoryKV();
    const before = new Library(kv, async () => { const p = asBefore(); p.episodes[0]!.commentsOff = true; return p; });
    await before.load();
    const old = (await before.openShow(FEED)).episodes[0]!;
    expect(old.commentsOff).toBe(true);
    before.addToQueue(old);
    await before.flush();
    await asEarlierVersion(kv);
    const library = new Library(kv, async () => { const p = parseFeed(rss, FEED); p.oversized = { channel: false }; return p; });
    await library.load();
    const told: { off?: boolean; denied?: string[] }[] = [];
    library.whenRead((parsed) => told.push({ off: parsed.episodes[0]!.commentsOff, denied: parsed.deniedItems }));
    const now = (await library.openShow(FEED)).episodes[0]!;
    expect(now.id).toBe(`${FEED}\u0001arts-42`);
    expect(told).toEqual([{ off: true, denied: expect.arrayContaining(['arts-42']) }]);
    expect(library.queue.map((e) => [e.id, e.commentsOff])).toEqual([[now.id, true]]);
    expect(library.latest(library.queue[0]!).commentsOff).toBe(true);
    // A read of the whole feed is the publisher's word, as ever: it lifts it.
    const whole = new Library(kv, async () => parseFeed(rss, FEED));
    await whole.load();
    await whole.openShow(FEED);
    expect(whole.queue.map((e) => [e.id, e.commentsOff])).toEqual([[now.id, undefined]]);
  });

  it('once per feed: a feed first read under this build is marked then, and its ids are never corrected afterwards', async () => {
    const kv = memoryKV();
    let read = asBefore;
    const library = new Library(kv, async () => read());
    await library.load();
    const old = (await library.openShow(FEED)).episodes[0]!;
    library.updateProgress(old, 180, 600);
    await library.flush();
    expect(await kv.get(`ids-v2:${digest(FEED)}`)).toBe(true);
    read = () => parseFeed(rss, FEED);
    const now = (await library.openShow(FEED)).episodes[0]!;
    expect(library.progress[now.id]).toBeUndefined();
    expect(library.progress[old.id]?.position).toBe(180);
    await library.flush();
    const restarted = new Library(kv, async () => read()); // the mark is kept
    await restarted.load();
    await restarted.openShow(FEED);
    expect(restarted.progress[now.id]).toBeUndefined();
    expect(restarted.progress[old.id]?.position).toBe(180);
    // An update's one read corrects, and is marked: nothing is corrected again, after a restart too.
    const { kv: updated } = await saved();
    const first = new Library(updated, async () => parseFeed(rss, FEED));
    await first.load();
    await first.openShow(FEED);
    expect(first.progress[now.id]?.position).toBe(180);
    await first.flush();
    expect(await updated.get(`ids-v2:${digest(FEED)}`)).toBe(true);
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
  /** An earlier version read `first` and saved its first episode at 180 s, in Up next; then this build. */
  const start = async (first: () => ReturnType<typeof parseFeed>) => {
    const kv = memoryKV();
    const before = new Library(kv, async () => first());
    await before.load();
    const old = (await before.openShow(FEED)).episodes[0]!;
    before.addToQueue(old);
    before.updateProgress(old, 180, 600);
    await before.flush();
    await asEarlierVersion(kv);
    let read = first;
    const library = new Library(kv, async () => read());
    await library.load();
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

  it('play?id=5 (guid-less, gone from the feed) and play?id=6 (a new episode, another title): nothing moves', async () => {
    const { library, old, refresh } = await start(asBefore(rss(item('Five', 'https://host.example.com/play?id=5', 5))));
    await refresh(() => parseFeed(rss(item('Six', 'https://host.example.com/play?id=6', 6)), FEED));
    expect(library.progress[`${FEED}\u0001Six`]).toBeUndefined();
    expect(library.isQueued(`${FEED}\u0001Six`)).toBe(false);
    expect(library.progress[old.id]?.position).toBe(180);
    expect(library.queue.map((e) => e.id)).toEqual([old.id]);
  });

  it('a guid-less episode gone from the feed, and a new one on the same file with another title: nothing moves', async () => {
    const { library, old, refresh } = await start(asBefore(rss(item('Monday news', 'https://example.com/latest.mp3', 5))));
    await refresh(() => parseFeed(rss(item('Tuesday news', 'https://example.com/latest.mp3', 6)), FEED));
    expect(library.progress[`${FEED}\u0001Tuesday news`]).toBeUndefined();
    expect(library.isQueued(`${FEED}\u0001Tuesday news`)).toBe(false);
    expect(library.progress[old.id]?.position).toBe(180);
    expect(library.queue.map((e) => e.id)).toEqual([old.id]);
  });

  it('GPT’s Morning/Midday replay: Morning marked played (its copy only in the cached feed), then Midday on latest.mp3: nothing moves; nor does the next day’s Morning news', async () => {
    for (const [title, day] of [['Midday news', 5], ['Morning news', 6]] as const) {
      const kv = memoryKV();
      let read = asBefore(rss(item('Morning news', 'https://example.com/latest.mp3', 5)));
      const first = new Library(kv, async () => read());
      await first.load();
      const parsed = await first.openShow(FEED);
      await first.subscribe(parsed);
      const morning = parsed.episodes[0]!;
      first.markPlayed(morning, true);
      await first.flush();
      await asEarlierVersion(kv);
      const library = new Library(kv, async () => read()); // a restart: the feed as cached
      await library.load();
      expect(library.episodes[FEED]?.map((e) => e.id)).toEqual([morning.id]);
      read = () => parseFeed(rss(item(title, 'https://example.com/latest.mp3', day) + item('Morning news', 'https://example.com/archive/morning.mp3', 5)), FEED);
      const next = await library.refreshAll();
      expect(next.failed).toEqual([]);
      const other = library.episodes[FEED]!.find((e) => e.enclosure.url === 'https://example.com/latest.mp3')!;
      expect(library.progress[other.id]).toBeUndefined(); // never marked played
      expect(library.progress[morning.id]?.played).toBe(true); // where it was
    }
  });

  it('a place saved with no copy of its episode (progress alone, or a played mark): never moved, not even on its exact address', async () => {
    for (const was of ['https://cdn.example.com/42.mp3', 'https://cdn.example.com/42.mp3?expires=1']) {
      const library = new Library(memoryKV(), async () => parseFeed(rss(item('arts-42', 'https://cdn.example.com/42.mp3', 5)), FEED));
      const oldId = `${FEED}\u0001${was}`;
      await library.load();
      library.progress[oldId] = { position: 180, duration: 600, played: true, updatedAt: 1 };
      await library.openShow(FEED);
      expect(library.progress[`${FEED}\u0001arts-42`]).toBeUndefined();
      expect(library.progress[oldId]?.position).toBe(180);
    }
  });

  it('the same title in another case, or spaced: the same episode, still moved', async () => {
    const { library, refresh } = await start(asBefore(rss(item('Arts Forty-Two', 'https://cdn.example.com/42.mp3', 5))));
    const now = (await refresh(() => parseFeed(rss(item('arts-42', 'https://cdn.example.com/42.mp3', 5)).replace('<title>arts-42</title>', '<title>  arts forty-two </title>'), FEED))).episodes[0]!;
    expect(library.progress[now.id]?.position).toBe(180);
    expect(library.queue.map((e) => e.id)).toEqual([now.id]);
  });

  it('an address that expires (only its query changed): not matched (the migration is exact only); the old record stays as it was', async () => {
    const { library, old, refresh } = await start(asBefore(rss(item('arts-42', 'https://cdn.example.com/42.mp3?expires=1', 5))));
    expect(old.id).toBe(`${FEED}\u0001https://cdn.example.com/42.mp3?expires=1`);
    const now = (await refresh(() => parseFeed(rss(item('arts-42', 'https://cdn.example.com/42.mp3?expires=2', 5) + item('arts-41', 'https://cdn.example.com/41.mp3?expires=2', 4)), FEED))).episodes.find((e) => e.guid === 'arts-42')!;
    expect(library.progress[now.id]).toBeUndefined();
    expect(library.progress[old.id]?.position).toBe(180);
    expect(library.queue.map((e) => e.id)).toEqual([old.id]);
  });

  it('a guid-less episode now on an address an id was corrected from: that address is its own (marked played, saved, looked up as itself)', async () => {
    const { library, old, refresh } = await start(asBefore(rss(item('Monday', 'https://example.com/latest.mp3', 5))));
    const mon = (await refresh(() => parseFeed(rss(item('Monday', 'https://example.com/latest.mp3', 5)), FEED))).episodes[0]!;
    expect(mon.id).toBe(`${FEED}\u0001Monday`);
    expect(library.progress[mon.id]?.position).toBe(180); // moved
    // Tuesday, with no guid, on latest.mp3 (its id the old one); Monday archived elsewhere.
    const tuesdayItem = `<item><title>Tuesday</title><pubDate>${new Date(Date.UTC(2026, 0, 6)).toUTCString()}</pubDate><enclosure url="https://example.com/latest.mp3" type="audio/mpeg" length="1"/></item>`;
    const third = await refresh(() => parseFeed(rss(tuesdayItem + item('Monday', 'https://example.com/archive/mon.mp3', 5)), FEED));
    const tuesday = third.episodes.find((e) => e.title === 'Tuesday')!;
    expect(tuesday.id).toBe(old.id);
    library.markPlayed(tuesday, true);
    expect(library.progress[tuesday.id]?.played).toBe(true);
    expect(library.progress[mon.id]).toMatchObject({ position: 180, played: false });
    expect(library.latest(tuesday).title).toBe('Tuesday');
    library.updateProgress(tuesday, 30, 600);
    expect(library.progress[mon.id]?.position).toBe(180);
  });

  it('GPT’s two-refresh replay: Monday marked played; Tuesday, guid-less, takes latest.mp3; then Tuesday gets a guid there: Monday keeps its flag, Tuesday is never played', async () => {
    const LATEST = 'https://example.com/latest.mp3', ARCHIVE = 'https://example.com/archive/mon.mp3';
    const tuesday = (guid: string) => `<item><title>Tuesday</title><pubDate>${new Date(Date.UTC(2026, 0, 6)).toUTCString()}</pubDate><enclosure url="${LATEST}" type="audio/mpeg" length="1"/>${guid}</item>`;
    const kv = memoryKV();
    let read = asBefore(rss(item('Monday', LATEST, 5)));
    const before = new Library(kv, async () => read());
    await before.load();
    const parsed = await before.openShow(FEED);
    await before.subscribe(parsed);
    const monday = parsed.episodes[0]!;
    before.markPlayed(monday, true);
    await before.flush();
    await asEarlierVersion(kv);
    const library = new Library(kv, async () => read());
    await library.load();
    // The first read under this build: Tuesday, guid-less, holds the old id, so nothing moves.
    read = () => parseFeed(rss(tuesday('') + item('Monday', ARCHIVE, 5)), FEED);
    expect((await library.refreshAll()).failed).toEqual([]);
    expect(library.episodes[FEED]!.find((e) => e.title === 'Tuesday')!.id).toBe(monday.id);
    expect(library.progress[`${FEED}\u0001Monday`]).toBeUndefined();
    expect(await kv.get(`ids-v2:${digest(FEED)}`)).toBe(true);
    // The second: Tuesday's guid, on the same address. The cached copy is Tuesday now, but the
    // feed has been checked: nothing moves, now or after a restart.
    read = () => parseFeed(rss(tuesday('<guid>tue</guid>') + item('Monday', ARCHIVE, 5)), FEED);
    await library.refreshAll();
    for (const lib of [library, new Library(kv, async () => read())]) {
      if (lib !== library) { await lib.load(); await lib.refreshAll(); }
      expect(lib.progress[`${FEED}\u0001tue`]).toBeUndefined();
      expect(lib.progress[monday.id]?.played).toBe(true);
    }
  });
});
