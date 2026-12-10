// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileChartStore } from '../server/charts.ts';
import { CHART_FRESH_MS, CHART_TIMEOUT_MS, Discovery, fromItunesRss, fromMarketingFeed, fromPodcastIndex, LIGHTNING_POOL, lightningShows, NoPodcastIndexKey } from '../server/discovery.ts';
import { Charts } from '../src/lib/charts.svelte.ts';

/** One entry, in the shape the live feed had. */
const entry = (id: string, name: string) => ({
  'im:name': { label: name },
  'im:image': [{ label: 'https://img.example/a.jpg/55x55bb.png', attributes: { height: '55' } }, { label: 'https://img.example/a.jpg/170x170bb.png', attributes: { height: '170' } }],
  summary: { label: 'About it' },
  title: { label: `${name} - Host` },
  id: { label: `https://podcasts.apple.com/gb/podcast/x/id${id}?uo=2`, attributes: { 'im:id': id } },
  'im:artist': { label: 'Host' },
});
const RSS = { feed: { entry: [entry('1', 'One'), entry('2', 'Two')] } };
const MARKETING = { feed: { results: [{ id: '1', name: 'One', artistName: 'Host', artworkUrl100: 'https://img.example/a.jpg/100x100bb.png' }] } };
const LOOKUP = { results: [{ collectionId: 1, feedUrl: 'https://example.com/1', collectionName: 'One' }, { collectionId: 2, feedUrl: 'https://example.com/2', collectionName: 'Two' }] };

type Answers = { rss?: unknown; marketing?: unknown; lookup?: unknown };
/** A getJson whose sources answer, or fail when they have no answer. */
const web = (answers: Answers) => vi.fn((url: string, _headers?: Record<string, string>, _timeoutMs?: number) => {
  const a = url.includes('/rss/toppodcasts') ? answers.rss : url.includes('marketingtools') ? answers.marketing : url.includes('/lookup') ? answers.lookup : undefined;
  return a === undefined ? Promise.reject(new Error('timed out')) : Promise.resolve(a);
});
const settle = () => new Promise((r) => setTimeout(r, 5));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sofa-charts-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('reading Apple’s charts', () => {
  it('reads the iTunes RSS chart: id, title, author, large artwork', () => {
    expect(fromItunesRss(RSS)[0]).toEqual({ feedUrl: '', itunesId: '1', title: 'One', author: 'Host', image: 'https://img.example/a.jpg/600x600bb.jpg', description: 'About it', source: 'itunes' });
    expect(fromItunesRss({ feed: { entry: entry('9', 'Only') } })).toHaveLength(1);
  });

  it('reads the marketing feed', () => {
    expect(fromMarketingFeed(MARKETING)).toEqual([{ feedUrl: '', itunesId: '1', title: 'One', author: 'Host', image: 'https://img.example/a.jpg/600x600bb.jpg', source: 'itunes' }]);
  });

  it('ignores junk', () => {
    for (const junk of [null, {}, { feed: {} }, { feed: { entry: [null, {}, { id: { attributes: { 'im:id': 'x;y' } }, 'im:name': { label: 'Bad' } }] } }]) expect(fromItunesRss(junk)).toEqual([]);
    for (const junk of [null, {}, { feed: { results: [null, { id: 'bad', name: 'x' }] } }]) expect(fromMarketingFeed(junk)).toEqual([]);
  });
});

describe('charts', () => {
  it('asks the iTunes feed first, with a short time limit, and not the marketing feed', async () => {
    const get = web({ rss: RSS, marketing: MARKETING, lookup: LOOKUP });
    const d = new Discovery({ country: 'gb' }, get);
    expect((await d.chart()).map((r) => r.title)).toEqual(['One', 'Two']);
    expect(get.mock.calls[0]![0]).toContain('itunes.apple.com/gb/rss/toppodcasts');
    expect(get.mock.calls[0]![2]).toBe(CHART_TIMEOUT_MS);
    expect(get.mock.calls.some(([url]) => url.includes('marketingtools'))).toBe(false);
    await settle();
    expect((await d.chart()).map((r) => r.feedUrl)).toEqual(['https://example.com/1', 'https://example.com/2']);
  });

  it('falls back to the marketing feed', async () => {
    expect(await new Discovery({ country: 'gb' }, web({ marketing: MARKETING, lookup: LOOKUP })).chart()).toHaveLength(1);
    expect(await new Discovery({ country: 'gb' }, web({ rss: { feed: {} }, marketing: MARKETING })).chart()).toHaveLength(1);
  });

  it('Apple’s charts come from Apple, with a Podcast Index key too', async () => {
    const get = web({ rss: RSS });
    expect(await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, get).chart()).toHaveLength(2);
    expect(get.mock.calls.some(([url]) => url.includes('podcastindex'))).toBe(false);
  });

  it('asks for a category by genre, with no marketing fallback', async () => {
    const get = web({ rss: RSS, marketing: MARKETING });
    await new Discovery({ country: 'gb' }, get).chart('comedy');
    expect(get.mock.calls[0]![0]).toContain('/genre=1303/');
    await expect(new Discovery({ country: 'gb' }, web({ marketing: MARKETING })).chart('comedy')).rejects.toThrow();
  });

  it('works without the lookup; the feed is found when the show is opened', async () => {
    const d = new Discovery({ country: 'gb' }, web({ rss: RSS }));
    expect((await d.chart())[0]).toMatchObject({ title: 'One', feedUrl: '', itunesId: '1' });
    expect(await new Discovery({ country: 'gb' }, web({ lookup: LOOKUP })).feedFor('2')).toBe('https://example.com/2');
    const get = web({ lookup: LOOKUP });
    expect(await new Discovery({ country: 'gb' }, get).feedFor('2&x=1')).toBe('');
    expect(get).not.toHaveBeenCalled();
  });

  it('skips the lookup for shows whose feed it already knows', async () => {
    const get = web({ rss: RSS, lookup: LOOKUP });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart();
    await settle();
    await d.refreshChart('top');
    expect(get.mock.calls.filter(([url]) => url.includes('/lookup'))).toHaveLength(1);
  });

  it('serves the chart saved on disk when every feed fails, even after a restart', async () => {
    const file = join(dir, 'sub', 'charts.json');
    await new Discovery({ country: 'gb' }, web({ rss: RSS, lookup: LOOKUP }), () => 1000, new FileChartStore(file)).chart();
    await settle();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const down = web({});
    const later = 1000 + CHART_FRESH_MS / 1000 + 1;
    const d = new Discovery({ country: 'gb' }, down, () => later, new FileChartStore(file));
    expect((await d.chart()).map((r) => r.feedUrl)).toEqual(['https://example.com/1', 'https://example.com/2']);
    expect(down).toHaveBeenCalled(); // refreshed behind it
    await settle();
    expect(await d.chart()).toHaveLength(2); // and the failure did not harm it
    expect(JSON.parse(readFileSync(file, 'utf8')).charts['itunes:gb:top'].results).toHaveLength(2);
  });

  it('writes beside the saved file under a name of its own, and leaves nothing behind', async () => {
    const file = join(dir, 'charts.json');
    mkdirSync(`${file}.tmp`); // what another server may be in the middle of
    const onError = vi.fn(), chart = { at: 1, results: fromItunesRss(RSS) };
    new FileChartStore(file, onError).set('a', chart);
    expect(onError).not.toHaveBeenCalled();
    expect(readdirSync(dir).sort()).toEqual(['charts.json', 'charts.json.tmp']);
    rmSync(file); mkdirSync(join(file, 'x'), { recursive: true }); // can't be replaced
    new FileChartStore(file, onError).set('a', chart);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir).sort()).toEqual(['charts.json', 'charts.json.tmp']);
  });

  it('an old chart is served at once, then replaced', async () => {
    let now = 1000;
    const answers: Answers = { rss: RSS, lookup: LOOKUP };
    const d = new Discovery({ country: 'gb' }, web(answers), () => now);
    await d.chart();
    await settle();
    now += CHART_FRESH_MS / 1000 + 1;
    answers.rss = { feed: { entry: [entry('2', 'Two')] } };
    expect(await d.chart()).toHaveLength(2);
    await settle();
    expect(await d.chart()).toHaveLength(1);
  });

  it('fails only when nothing has ever been saved; a damaged file is no chart', async () => {
    const file = join(dir, 'charts.json');
    writeFileSync(file, '{"charts":{"itunes:gb:top":{"at":1,"results":[{"x":1}]},"b":null}');
    await expect(new Discovery({ country: 'gb' }, web({}), undefined, new FileChartStore(file)).chart()).rejects.toThrow('timed out');
  });

  it('opening a card while the chart’s lookup for it is under way shares that lookup (one, not two)', async () => {
    let answer: (v: unknown) => void = () => undefined;
    const lookups: string[] = [];
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: [entry('1', 'One')] } });
      if (url.includes('/lookup')) { lookups.push(url); return new Promise((ok) => { answer = ok; }); }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart();
    await settle();
    const opened = d.feedFor('1');
    await settle();
    expect(lookups).toHaveLength(1);
    answer({ results: [{ collectionId: 1, feedUrl: 'https://example.com/1', collectionName: 'One' }] });
    expect(await opened).toBe('https://example.com/1');
    expect(lookups).toHaveLength(1);
  });

  it('a shared lookup that fails (or times out) is passed on as a failure, never as “no feed”: opening again finds it', async () => {
    let fail: (e: Error) => void = () => undefined;
    let lookups = 0;
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: [entry('1', 'One')] } });
      if (url.includes('/lookup')) {
        lookups++;
        return lookups === 1 ? new Promise((_ok, no) => { fail = no; }) : Promise.resolve({ results: [{ collectionId: 1, feedUrl: 'https://example.com/1', collectionName: 'One' }] });
      }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart();
    await settle();
    const opened = d.feedFor('1').then((v) => ({ v }), (e: Error) => ({ e }));
    await settle();
    fail(new Error('timed out'));
    expect(await opened).toEqual({ e: expect.objectContaining({ message: 'timed out' }) });
    expect(await d.feedFor('1')).toBe('https://example.com/1');
  });

  it('a shared lookup that times out fails only its own shows: another lookup’s feed address is kept, and each card answers for itself', async () => {
    const pending: { ok: (v: unknown) => void; no: (e: Error) => void }[] = [];
    const lookups: string[] = [];
    let appleDown = false;
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: url.includes('genre=') ? [entry('1', 'One'), entry('2', 'Two')] : [entry('1', 'One')] } });
      if (url.includes('/lookup')) {
        lookups.push(url);
        if (appleDown) return Promise.reject(new Error('Apple unavailable'));
        return new Promise((ok, no) => { pending.push({ ok, no }); });
      }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart('top');
    await settle();
    await d.chart('news'); // shares show 1's lookup, asks for show 2 alone
    await settle();
    expect(lookups.map((u) => new URL(u).searchParams.get('id'))).toEqual(['1', '2']);
    pending[1]!.ok({ results: [{ collectionId: 2, feedUrl: 'https://example.com/2', collectionName: 'Two' }] });
    await settle();
    // Show 1's lookup still under way: show 2's address is known already (kept as its own lookup answered).
    appleDown = true;
    const meanwhile = lookups.length;
    expect(await d.feedFor('2')).toBe('https://example.com/2');
    expect(lookups.length).toBe(meanwhile);
    appleDown = false;
    pending[0]!.no(new Error('timed out'));
    await settle();
    appleDown = true;
    // Show 2's address was kept: no lookup needed, even with Apple down.
    const before = lookups.length;
    expect(await d.feedFor('2')).toBe('https://example.com/2');
    expect(lookups.length).toBe(before);
    // Show 1 is still on News (its lookup failed, not "no feed"), and opening it says Apple can't be reached.
    expect((await d.chart('news')).map((r) => [r.title, r.feedUrl])).toEqual([['One', ''], ['Two', 'https://example.com/2']]);
    await expect(d.feedFor('1')).rejects.toThrow('Apple unavailable');
  });

  it('what lookups found is only a bridge while a chart fill is under way: once it settles, a show not on any chart is looked up afresh', async () => {
    const pending: ((v: unknown) => void)[] = [];
    const lookups: string[] = [];
    let url3 = 'https://old.example.com/3';
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: [entry('1', 'One')] } });
      if (url.includes('/lookup')) {
        const id = new URL(url).searchParams.get('id');
        lookups.push(id!);
        if (id === '3') return Promise.resolve({ results: [{ collectionId: 3, feedUrl: url3, collectionName: 'Three' }] });
        return new Promise((ok) => { pending.push(ok); });
      }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart('top');
    await settle(); // Trending's fill is under way (its lookup for show 1 not answered)
    expect(await d.feedFor('3')).toBe('https://old.example.com/3');
    pending[0]!({ results: [{ collectionId: 1, feedUrl: 'https://example.com/1', collectionName: 'One' }] });
    await settle(); // the fill settles
    url3 = 'https://new.example.com/3'; // show 3 moved its feed meanwhile
    expect(await d.feedFor('3')).toBe('https://new.example.com/3');
    expect(lookups).toEqual(['1', '3', '3']);
  });

  it('two charts with the same show share one lookup for it; a feed address found is never replaced by an empty answer', async () => {
    const answers: ((v: unknown) => void)[] = [];
    const lookups: string[] = [];
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: url.includes('genre=') ? [entry('1', 'One'), entry('2', 'Two')] : [entry('1', 'One')] } });
      if (url.includes('/lookup')) { lookups.push(url); return new Promise((ok) => { answers.push(ok); }); }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    await d.chart('top');
    await settle();
    await d.chart('news');
    await settle();
    const opened = d.feedFor('1');
    await settle();
    // Trending's lookup has show 1; News's asks only for show 2.
    expect(lookups.map((u) => new URL(u).searchParams.get('id'))).toEqual(['1', '2']);
    answers[0]!({ results: [{ collectionId: 1, feedUrl: 'https://example.com/1', collectionName: 'One' }] });
    answers[1]!({ results: [] });
    expect(await opened).toBe('https://example.com/1');
    await settle();
    expect((await d.chart('news')).map((r) => [r.title, r.feedUrl])).toEqual([['One', 'https://example.com/1']]);
    expect(await d.feedFor('1')).toBe('https://example.com/1');
  });

  it('a refresh of all-new shows whose lookup finds no feeds keeps the last playable chart: only cards with a feed address count', async () => {
    let now = 1_000_000;
    let rss: unknown = { feed: { entry: [entry('1', 'One')] } };
    let lookup: unknown = LOOKUP;
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve(rss);
      if (url.includes('/lookup')) return Promise.resolve(lookup);
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get, () => now);
    await d.chart();
    await settle();
    expect((await d.chart()).map((r) => [r.title, r.feedUrl])).toEqual([['One', 'https://example.com/1']]);
    // An hour later: a chart of shows never seen, and Apple knows no feed for them.
    now += CHART_FRESH_MS / 1000 + 1;
    rss = { feed: { entry: [entry('8', 'Eight'), entry('9', 'Nine')] } };
    lookup = { results: [] };
    await d.refreshChart('top');
    await settle();
    expect((await d.chart()).map((r) => [r.title, r.feedUrl])).toEqual([['One', 'https://example.com/1']]);
  });

  it('a one-show chart whose lookup comes back empty keeps its show; a lookup under way is the refresh (one, never two)', async () => {
    let answer: (v: unknown) => void = () => undefined;
    const lookups: string[] = [];
    const get = vi.fn((url: string) => {
      if (url.includes('/rss/toppodcasts')) return Promise.resolve({ feed: { entry: [entry('1', 'One')] } });
      if (url.includes('/lookup')) { lookups.push(url); return new Promise((ok) => { answer = ok; }); }
      return Promise.reject(new Error('no'));
    });
    const d = new Discovery({ country: 'gb' }, get);
    expect(await d.chart()).toHaveLength(1);
    // The saved chart is incomplete: each request would refresh it, but the lookup under way is that refresh.
    await d.chart(); await d.chart();
    await settle();
    expect(lookups).toHaveLength(1);
    expect(get.mock.calls.filter(([url]) => url.includes('/rss/toppodcasts'))).toHaveLength(1);
    answer({ results: [] }); // Apple knows no feed for it
    await settle();
    expect((await d.chart()).map((r) => r.title)).toEqual(['One']); // not an empty chart
  });
});

describe('the rows on Home', () => {
  it('keep what they show when a later refresh fails', async () => {
    const load = vi.fn().mockResolvedValue(fromItunesRss(RSS));
    const charts = new Charts(load);
    await charts.refresh(1);
    expect(charts.top).toMatchObject({ phase: 'ready' });
    load.mockRejectedValue(new Error('down'));
    await charts.refresh(1 + 60 * 60_000);
    expect(charts.top.phase).toBe('ready');
    expect(charts.top.results).toHaveLength(2);
  });

  it('recover after failing at first', async () => {
    const load = vi.fn().mockRejectedValue(new Error('down'));
    const charts = new Charts(load);
    await charts.refresh();
    expect(charts.top.phase).toBe('error');
    load.mockResolvedValue(fromItunesRss(RSS));
    await charts.refresh();
    expect(charts.top.phase).toBe('ready');
  });

  it('during an outage asks less and less often, and starts over when Home is opened again', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValue(new Error('down'));
    const charts = new Charts(load), each = charts.rows.length;
    const asked = () => load.mock.calls.length / each;
    let stop = charts.watch();
    const at: number[] = [];
    for (let s = 1; s <= 1800; s++) { const before = asked(); await vi.advanceTimersByTimeAsync(1000); if (asked() > before) at.push(s); }
    expect(at.slice(0, 5)).toEqual([10, 30, 70, 150, 310]);
    expect(at.length).toBeLessThan(12); // it was 180
    stop();
    stop = charts.watch();
    const before = asked();
    load.mockResolvedValue(fromItunesRss(RSS));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked()).toBe(before + 1);
    expect(charts.top.phase).toBe('ready');
    stop();
    vi.useRealTimers();
  });

  it('while Home stays open, looks again after an hour', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockResolvedValue(fromItunesRss(RSS));
    const charts = new Charts(load);
    const stop = charts.watch();
    await vi.advanceTimersByTimeAsync(55 * 60_000);
    const once = charts.rows.length;
    expect(load).toHaveBeenCalledTimes(once);
    load.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(load).toHaveBeenCalledTimes(2 * once); // and a failure is not tried every ten seconds
    expect(charts.top.results).toHaveLength(2);
    load.mockResolvedValue([fromItunesRss(RSS)[0]!]);
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(charts.top.results).toHaveLength(1);
    stop();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(load).toHaveBeenCalledTimes(3 * once);
    vi.useRealTimers();
  });
});

describe('the Lightning shows (Podcast Index value feeds)', () => {
  const NOW = 1_800_000_000;
  const day = 24 * 60 * 60;
  const value = { model: { type: 'lightning', method: 'keysend' }, destinations: [{ name: 'Host', type: 'node', address: '02ab', split: 100 }] };
  const feed = (id: number, extra: Record<string, unknown> = {}) => ({ id, url: `https://example.com/v${id}.xml`, title: `Value ${id}`, author: 'Host', artwork: `https://img.example/${id}.jpg`, language: 'en', dead: 0, lastUpdateTime: NOW - day, popularity: 100 - id, value, ...extra });
  /** Most popular first, as Podcast Index sends them. */
  const BYTAG = { status: 'true', feeds: [feed(1), feed(2, { dead: 1 }), feed(3, { lastUpdateTime: NOW - 90 * day }), feed(4, { language: 'de' }), feed(5, { value: { destinations: [] } }), feed(6, { language: 'en-US' }), feed(7, { language: '' })], count: 7 };
  const pi = (answer: () => unknown) => vi.fn((url: string, _headers?: Record<string, string>, _timeoutMs?: number) => (url.includes('/podcasts/bytag') ? Promise.resolve().then(answer) : Promise.reject(new Error('not this'))));

  it('keeps live, recent, English value feeds, most popular first, each marked tippable', () => {
    const shows = lightningShows(BYTAG, NOW);
    expect(shows.map((s) => s.title)).toEqual(['Value 1', 'Value 6', 'Value 7']);
    expect(shows.every((s) => s.value === true && s.source === 'podcastindex')).toBe(true);
    for (const junk of [null, {}, { feeds: [null, { url: 'javascript:x', value }] }]) expect(lightningShows(junk, NOW)).toEqual([]);
  });

  it('without a key: none are asked for, and the server says a key is needed', async () => {
    const get = pi(() => BYTAG);
    await expect(new Discovery({ country: 'gb' }, get).lightning()).rejects.toBeInstanceOf(NoPodcastIndexKey);
    expect(get.mock.calls.some(([url]) => url.includes('podcastindex'))).toBe(false);
  });

  it('with a key: asks for value feeds by tag, signed, with the short time limit', async () => {
    const get = pi(() => BYTAG);
    const shows = await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, get, () => NOW).lightning();
    expect(shows).toHaveLength(3);
    const [url, headers, timeout] = get.mock.calls[0]!;
    expect(url).toBe(`https://api.podcastindex.org/api/1.0/podcasts/bytag?podcast-value&max=${LIGHTNING_POOL}`);
    expect(headers).toHaveProperty('X-Auth-Key', 'K');
    expect(JSON.stringify(headers)).not.toContain('"S"');
    expect(timeout).toBe(CHART_TIMEOUT_MS);
  });

  it('the last good list is kept on disk: served at once after a restart, refreshed behind it when old, and never replaced by nothing', async () => {
    const file = join(dir, 'charts.json');
    await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, pi(() => BYTAG), () => NOW, new FileChartStore(file)).lightning();
    expect(JSON.parse(readFileSync(file, 'utf8')).charts['podcastindex:lightning'].results).toHaveLength(3);

    // Restarted, and Podcast Index is down: the saved list, at once.
    let answer: () => unknown = () => { throw new Error('down'); };
    let now = NOW + CHART_FRESH_MS / 1000 + 1;
    const get = pi(() => answer());
    const d = new Discovery({ country: 'gb', key: 'K', secret: 'S' }, get, () => now, new FileChartStore(file));
    expect(await d.lightning()).toHaveLength(3);
    expect(get).toHaveBeenCalledTimes(1); // tried behind it
    await settle();
    // An empty answer is no list.
    answer = () => ({ feeds: [] });
    await expect(d.refreshLightning()).rejects.toThrow(/No Lightning shows/);
    expect(await d.lightning()).toHaveLength(3);
    await settle(); // its refresh behind it, also empty
    // A good answer replaces it; fresh, it is not asked for again.
    answer = () => ({ feeds: [feed(9)] });
    await d.refreshLightning();
    const calls = get.mock.calls.length;
    expect((await d.lightning()).map((s) => s.title)).toEqual(['Value 9']);
    now += 60;
    await d.lightning();
    expect(get.mock.calls.length).toBe(calls);
    // Several asking at once share one request.
    const before = get.mock.calls.length;
    await Promise.all([d.refreshLightning(), d.refreshLightning()]);
    expect(get.mock.calls.length).toBe(before + 1);
  });

  it('a date more than a day ahead isn’t recent: an episode’s falls back to the feed’s last update', () => {
    const old = NOW - 200 * day, ahead = NOW + 365 * day;
    const shows = lightningShows({ feeds: [
      feed(1, { lastUpdateTime: old, newestItemPubdate: ahead }), // the reviewer's case: out
      feed(2, { lastUpdateTime: NOW - day, newestItemPubdate: ahead }), // falls back to a recent update: in
      feed(3, { lastUpdateTime: ahead }), // only a future update: out
      feed(4, { lastUpdateTime: old, newestItemPubdate: NOW + 300 }), // clocks a little apart: in
      feed(5, { lastUpdateTime: old, newestItemPubdate: NOW + 3600 }), // an hour ahead: out
      feed(6, { lastUpdateTime: old, newestItemPubdate: NOW + day }), // a day ahead: out
      feed(7, { lastUpdateTime: old, newestItemPubdate: NOW + 600 }), // exactly ten minutes ahead: out
      feed(8, { lastUpdateTime: old, newestItemPubdate: NOW + 599 }), // just under: in
    ] }, NOW);
    expect(shows.map((s) => s.title)).toEqual(['Value 2', 'Value 4', 'Value 8']);
  });

  it('recent means the newest episode when Podcast Index gives its date, else the feed’s last update', () => {
    const old = NOW - 200 * day;
    const shows = lightningShows({ feeds: [
      feed(1, { lastUpdateTime: NOW - day, newestItemPubdate: old }), // the feed changed, no new episode: out
      feed(2, { lastUpdateTime: old, newestItemPubdate: NOW - day }), // a new episode: in
      feed(3, { lastUpdateTime: old, newestItemPublishTime: NOW - day }),
      feed(4, { lastUpdateTime: NOW - day }), // no episode date: the update time
    ] }, NOW);
    expect(shows.map((s) => s.title)).toEqual(['Value 2', 'Value 3', 'Value 4']);
  });
});

describe('search by source', () => {
  const APPLE = { results: [{ feedUrl: 'https://example.com/apple', collectionName: 'Apple show' }] };
  const ALL = { feeds: [{ url: 'https://example.com/a', title: 'A' }, { url: 'https://example.com/b', title: 'B' }] };
  const VALUED = { feeds: [{ url: 'https://example.com/b', title: 'B' }] };
  const directory = (valued: () => unknown = () => VALUED) => vi.fn((url: string, _headers?: Record<string, string>) => {
    if (url.startsWith('https://itunes.apple.com/search')) return Promise.resolve(APPLE);
    if (url.includes('/search/byterm')) return url.includes('val=any') ? Promise.resolve().then(valued) : Promise.resolve(ALL);
    return Promise.reject(new Error('unexpected'));
  });

  it('Podcast Index with a key and when asked, marking the value-enabled results', async () => {
    const get = directory();
    const results = await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, get).search('bitcoin', 'podcastindex');
    expect(results.map((r) => [r.title, r.value ?? false])).toEqual([['A', false], ['B', true]]);
    expect(get.mock.calls.map(([url]) => url).sort()).toEqual([
      'https://api.podcastindex.org/api/1.0/search/byterm?q=bitcoin&max=40',
      'https://api.podcastindex.org/api/1.0/search/byterm?q=bitcoin&max=40&val=any',
    ]);
    expect(get.mock.calls.every(([, headers]) => headers?.['X-Auth-Key'] === 'K')).toBe(true);
  });

  it('the marks are only a hint: if their lookup fails or is malformed, the results still come', async () => {
    for (const valued of [() => { throw new Error('down'); }, () => ({ feeds: [null, 7, { url: 'https://example.com/b' }] }), () => ({ feeds: 'x' }), () => null]) {
      const results = await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, directory(valued)).search('bitcoin', 'podcastindex');
      expect(results.map((r) => r.title)).toEqual(['A', 'B']);
    }
    // Malformed entries in the main results are skipped, not fatal.
    expect(fromPodcastIndex({ feeds: [null, 'x', { url: 'https://example.com/a', title: 'A' }] }).map((r) => r.title)).toEqual(['A']);
  });

  it('exactly the source asked for: Apple when asked, even with a key; Podcast Index without a key is refused, never Apple instead', async () => {
    const get = directory();
    const results = await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, get).search('bitcoin', 'itunes');
    expect(results.map((r) => r.source)).toEqual(['itunes']);
    expect(get.mock.calls.some(([url]) => url.includes('podcastindex'))).toBe(false);
    const none = directory();
    await expect(new Discovery({ country: 'gb' }, none).search('bitcoin', 'podcastindex')).rejects.toBeInstanceOf(NoPodcastIndexKey);
    expect(none).not.toHaveBeenCalled();
  });
});
