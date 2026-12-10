// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileChartStore } from '../server/charts.ts';
import { CHART_FRESH_MS, CHART_TIMEOUT_MS, Discovery, fromItunesRss, fromMarketingFeed } from '../server/discovery.ts';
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

  it('falls back to Apple when Podcast Index fails', async () => {
    expect(await new Discovery({ country: 'gb', key: 'K', secret: 'S' }, web({ rss: RSS })).chart()).toHaveLength(2);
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

  it('warming up tries again until every chart is there', async () => {
    const answers: Answers = {};
    const d = new Discovery({ country: 'gb' }, web(answers));
    setTimeout(() => { answers.rss = RSS; }, 10);
    await d.warm(20, 5);
    expect(await d.chart('science')).toHaveLength(2);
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
