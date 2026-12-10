// The discovery switches (Settings → Discovery), saved on the TV, and what Home, Search and
// Settings do with them. The server is faked: no directory is contacted, and there is no key.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PodcastSummary, RowId, ServerConfig } from '../shared/api.ts';
import type { Episode, Show } from '../src/lib/types.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { api } = await import('../src/lib/api.ts');
const { app } = await import('../src/lib/app.svelte.ts');
const { charts, Charts } = await import('../src/lib/charts.svelte.ts');
const { Sources, SOURCES_KEY } = await import('../src/lib/sources.svelte.ts');
const Home = (await import('../src/ui/screens/Home.svelte')).default;
const Search = (await import('../src/ui/screens/Search.svelte')).default;
const Settings = (await import('../src/ui/screens/Settings.svelte')).default;

const summary = (n: number, value = false): PodcastSummary => ({ feedUrl: `https://example.com/${n}.xml`, title: `Show ${n}`, author: 'Host', image: '', source: value ? 'podcastindex' : 'itunes', ...(value ? { value: true as const } : {}) });
const APPLE = [summary(1), summary(2)];
const LIGHTNING = [summary(10, true), summary(11, true)];
const config = (key: boolean): ServerConfig => ({ discovery: key ? 'podcastindex' : 'itunes', sources: { apple: true, lightning: true }, nostrRelays: [], envWallet: false, mockWallet: false, defaultDailyBudgetSats: 0, dictation: false, version: 't' });
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); flushSync(); };
const text = () => document.body.textContent ?? '';
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const headings = () => [...document.querySelectorAll('h2')].map((h) => h.textContent?.trim());

/** A storage of its own, like the TV's browser profile. */
function storage(): Storage {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); }, clear: () => m.clear(), key: () => null, get length() { return m.size; } } as Storage;
}

describe('the switches', () => {
  const both = { apple: true, lightning: true };
  it('nothing is on until the server has said; then Apple, and Lightning only with a key; Search follows', () => {
    let key = false;
    const s = new Sources(storage(), () => key);
    expect([s.known, s.apple, s.lightning, s.search]).toEqual([false, false, false, null]);
    s.fromServer(both);
    expect([s.apple, s.lightningAvailable, s.lightning, s.search]).toEqual([true, false, false, 'itunes']);
    key = true;
    expect([s.apple, s.lightningAvailable, s.lightning, s.search]).toEqual([true, true, true, 'podcastindex']);
    s.fromServer({ apple: true, lightning: false });
    expect(s.search).toBe('itunes');
    s.fromServer({ apple: false, lightning: false });
    expect(s.search).toBeNull();
  });

  it('a change sends only that switch, and shows what the server merged (another tab’s choice of the other included)', async () => {
    const save = vi.fn(async (change: Partial<{ apple: boolean; lightning: boolean }>) => ({ apple: false, lightning: true, ...change })); // another tab switched Apple off
    const s = new Sources(storage(), () => true, save);
    s.fromServer(both);
    await s.set('lightning', false);
    expect(save).toHaveBeenCalledWith({ lightning: false });
    expect([s.apple, s.lightning]).toEqual([false, false]);
  });

  it('two quick changes of one switch, answered in reverse: the latest is shown, the older answer ignored', async () => {
    const answers: ((v: { apple: boolean; lightning: boolean }) => void)[] = [];
    const s = new Sources(storage(), () => true, () => new Promise((ok) => { answers.push(ok); }));
    s.fromServer(both);
    const first = s.set('apple', false), second = s.set('apple', true);
    answers[1]!({ apple: true, lightning: true });
    await second;
    answers[0]!({ apple: false, lightning: true }); // the older answer, late
    await first;
    expect(s.apple).toBe(true);
  });

  it('a change that can’t be saved goes back to what the server has, and says so', async () => {
    const s = new Sources(storage(), () => true, async () => { throw new Error('500'); });
    s.fromServer(both);
    await s.set('apple', false);
    expect([s.apple, s.failed]).toEqual([true, true]);
  });

  it('a test version’s copy in the browser is removed, never read', () => {
    const st = storage();
    st.setItem(SOURCES_KEY, '{"apple":false,"lightning":false}');
    const s = new Sources(st, () => true);
    expect(st.getItem(SOURCES_KEY)).toBeNull();
    s.fromServer(both);
    expect(s.apple).toBe(true);
  });
});

describe('the rows on Home follow them', () => {
  it('only the rows switched on are shown and asked for; none at all with both off', async () => {
    const load = vi.fn(async (id: RowId) => (id === 'lightning' ? LIGHTNING : APPLE));
    const c = new Charts(load);
    let apple = true, lightning = false;
    c.enabled = (id) => (id === 'lightning' ? lightning : apple);
    await c.refresh(0);
    expect(load.mock.calls.map(([id]) => id)).not.toContain('lightning');
    expect(c.shown.map((r) => r.id)).toEqual(['top', 'news', 'comedy', 'crime', 'history', 'science']);
    lightning = true; apple = false;
    c.enabled = (id) => (id === 'lightning' ? lightning : apple);
    load.mockClear();
    await c.refresh(1);
    expect(load.mock.calls.map(([id]) => id)).toEqual(['lightning']);
    expect(c.shown.map((r) => r.id)).toEqual(['lightning']);
    lightning = false;
    c.enabled = () => false;
    load.mockClear();
    await c.refresh(2);
    expect(load).not.toHaveBeenCalled();
    expect(c.shown).toEqual([]);
  });
});

describe('the screens', () => {
  let component: Record<string, unknown> | null = null;
  const show: Show = { key: 'https://mine.example.com/feed', feedUrl: 'https://mine.example.com/feed', title: 'My show', author: '', image: '', description: '', link: '' };
  const mine: Episode = { id: `${show.key}\u0001e`, showKey: show.key, guid: 'e', title: 'Mine 1', description: '', pubDate: Date.now() - 86_400_000, duration: 60, enclosure: { url: 'https://mine.example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };

  /** Answers a test left waiting: settled after it, so no row stays busy into the next test. */
  let held: ((e: Error) => void)[] = [];
  const hold = () => new Promise<PodcastSummary[]>((_ok, fail) => { held.push(fail); });
  beforeEach(async () => {
    localStorage.clear();
    vi.spyOn(api, 'saveSource').mockImplementation(async (c) => ({ apple: true, lightning: true, ...c }));
    app.sources.fromServer({ apple: true, lightning: true });
    localStorage.clear();
    document.body.innerHTML = '';
    for (const row of charts.rows) { row.results = []; row.phase = 'idle'; }
    vi.spyOn(api, 'opmlFiles').mockResolvedValue({ folder: '/x', files: [] });
    vi.spyOn(api, 'chart').mockResolvedValue(APPLE);
    vi.spyOn(api, 'lightning').mockResolvedValue(LIGHTNING);
    app.library.loaded = true;
  });
  afterEach(async () => {
    for (const fail of held) fail(new Error('test over'));
    held = [];
    await settle();
    if (component) await unmount(component);
    component = null;
    vi.restoreAllMocks();
    app.library.shows = {};
    app.library.episodes = {};
  });
  const subscribe = () => { app.library.shows = { [show.key]: show }; app.library.episodes = { [show.key]: [mine] }; };
  const home = async () => { component = mount(Home, { target: document.body }); await settle(); };

  it('Home without a key: Apple’s charts, no Lightning row, nothing asked of Podcast Index', async () => {
    app.config = config(false);
    await home();
    expect(headings()).toContain('Trending');
    expect(headings()).not.toContain('Lightning shows');
    expect(api.lightning).not.toHaveBeenCalled();
  });

  it('Home with a key: the Lightning shows after Trending, each card with a bolt', async () => {
    app.config = config(true);
    await home();
    expect(headings().slice(0, 2)).toEqual(['Trending', 'Lightning shows']);
    expect(byKey('home-lightning-https://example.com/10.xml')!.querySelector('[data-value]')).not.toBeNull();
    expect(byKey('home-top-https://example.com/1.xml')!.querySelector('[data-value]')).toBeNull();
  });

  it('the key becomes known after Home opened (the config comes later): the Lightning row is loaded then', async () => {
    app.config = config(false);
    await home();
    expect(api.lightning).not.toHaveBeenCalled();
    app.config = config(true);
    await settle();
    expect(api.lightning).toHaveBeenCalledTimes(1);
    expect(headings().slice(0, 2)).toEqual(['Trending', 'Lightning shows']);
  });

  it('the first focus goes to the first row with shows in it, Lightning included; Home isn’t busy waiting on Trending', async () => {
    app.config = config(true);
    vi.spyOn(api, 'chart').mockImplementation(hold); // Trending doesn't answer (until the test is over)
    await home();
    expect(document.querySelector('section')!.getAttribute('aria-busy')).toBe('false');
    const focusFirst = [...document.querySelectorAll('[data-autofocus]')].map((e) => e.getAttribute('data-key'));
    expect(focusFirst).toEqual(['home-lightning-https://example.com/10.xml']);
  });

  it('Trending failing while Lightning has shows: no “Search for a show” taking the first focus', async () => {
    app.config = config(true);
    const chart = vi.spyOn(api, 'chart').mockRejectedValue(new Error('down'));
    await home();
    expect(chart).toHaveBeenCalledWith('top');
    expect(charts.top.phase).toBe('error'); // it really failed
    expect(byKey('home-retry')).toBeNull();
    expect([...document.querySelectorAll('[data-autofocus]')].map((e) => e.getAttribute('data-key'))).toEqual(['home-lightning-https://example.com/10.xml']);
  });

  it('both off: Home shows only your own rows', async () => {
    app.config = config(true);
    app.sources.fromServer({ apple: false, lightning: false });
    subscribe();
    await home();
    expect(headings()).toEqual(['New episodes', 'Your shows']);
    expect(api.chart).not.toHaveBeenCalled();
    expect(api.lightning).not.toHaveBeenCalled();
  });

  it('both off with nothing of your own: says so, and offers what works: pasting a feed address, or Settings', async () => {
    app.config = config(true);
    app.sources.fromServer({ apple: false, lightning: false });
    await home();
    expect(text()).toContain('Apple Podcasts and Lightning shows are off');
    expect(byKey('home-search')!.textContent).toBe('Paste a feed address');
    expect(byKey('home-search')!.hasAttribute('data-autofocus')).toBe(true);
    expect(byKey('home-settings')!.textContent).toBe('Turn on a source in Settings');
    expect(document.querySelector('section')!.getAttribute('aria-busy')).toBe('false');
  });

  it('Settings sends the one switch pressed, and shows what the server keeps; a failed save says “Couldn’t save that setting”', async () => {
    app.config = config(true);
    const save = vi.spyOn(api, 'saveSource').mockImplementation(async (c) => ({ apple: true, lightning: false, ...c })); // another tab switched Lightning off
    component = mount(Settings, { target: document.body });
    await settle();
    byKey('src-apple')!.click();
    await settle();
    expect(save).toHaveBeenCalledWith({ apple: false });
    expect([app.sources.apple, app.sources.lightning]).toEqual([false, false]);
    save.mockRejectedValue(new Error('500'));
    byKey('src-apple')!.click();
    await settle();
    expect(app.sources.apple).toBe(false);
    expect(byKey('src-apple')!.textContent).toBe('Off');
    expect(byKey('src-failed')!.textContent).toBe('Couldn’t save that setting. Nothing changed.');
  });

  it('Settings: both switches with a key, saved when pressed', async () => {
    app.config = config(true);
    component = mount(Settings, { target: document.body });
    await settle();
    expect(byKey('src-apple')!.textContent).toBe('On');
    expect(byKey('src-lightning')!.textContent).toBe('On');
    byKey('src-lightning')!.click();
    flushSync();
    expect(byKey('src-lightning')!.textContent).toBe('Off');
    expect(byKey('src-lightning')!.getAttribute('aria-pressed')).toBe('false');
    byKey('src-apple')!.click();
    flushSync();
    expect(text()).toContain('Both off: Home shows only your own shows');
  });

  it('Settings without a key: Lightning shows says it needs one, with no switch', async () => {
    app.config = config(false);
    component = mount(Settings, { target: document.body });
    await settle();
    expect(byKey('src-lightning')).toBeNull();
    expect(byKey('src-lightning-needs')!.textContent).toBe('Needs a Podcast Index key');
    expect(byKey('src-apple')).not.toBeNull();
  });

  it('Search asks Podcast Index with a key and the switch on, else Apple; value-enabled results carry the bolt', async () => {
    const search = vi.spyOn(api, 'search').mockResolvedValue(LIGHTNING);
    for (const [key, lightning, source] of [[true, true, 'podcastindex'], [true, false, 'itunes'], [false, true, 'itunes']] as const) {
      app.config = config(key);
      app.sources.fromServer({ apple: true, lightning });
      search.mockClear();
      component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
      await settle();
      expect(search).toHaveBeenCalledWith('bitcoin', source);
      await unmount(component);
      component = null;
      // Search keeps its results for coming back to it: start afresh.
      (app.router.current as { kept?: unknown }).kept = undefined;
    }
    app.config = config(true);
    app.sources.fromServer({ apple: true, lightning: true });
    component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
    await settle();
    expect(document.querySelectorAll('[data-value]')).toHaveLength(2);
    expect(text()).toContain('From Podcast Index');
  });

  it('Search with both sources off: says so and asks no one; a pasted feed address still opens', async () => {
    const search = vi.spyOn(api, 'search').mockResolvedValue(LIGHTNING);
    app.config = config(true);
    app.sources.fromServer({ apple: false, lightning: false });
    (app.router.current as { kept?: unknown }).kept = undefined; // not the last test's results
    component = mount(Search, { target: document.body });
    await settle();
    expect(byKey('search-off')!.textContent).toBe('Search is off. Turn on a source in Settings, or paste a feed address.');
    await unmount(component);
    (app.router.current as { kept?: unknown }).kept = undefined;
    component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
    await settle();
    expect(search).not.toHaveBeenCalled();
    expect(byKey('search-off')).not.toBeNull();
    await unmount(component);
    (app.router.current as { kept?: unknown }).kept = undefined;
    const push = vi.spyOn(app.router, 'push').mockImplementation(() => undefined);
    component = mount(Search, { target: document.body, props: { query: 'https://feeds.example.com/show.xml' } });
    await settle();
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: 'show', feedUrl: 'https://feeds.example.com/show.xml' }));
    expect(search).not.toHaveBeenCalled();
  });
});
