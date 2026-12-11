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
// No relay is ever reached (Home's rows from Nostr need no key now): every connection fails at once.
vi.stubGlobal('WebSocket', class { readyState = 3; onerror: ((e: unknown) => void) | null = null; constructor() { queueMicrotask(() => this.onerror?.({})); } send() {} close() {} });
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
const config = (key: boolean): ServerConfig => ({ discovery: key ? 'podcastindex' : 'itunes', sources: { apple: true, lightning: true }, nostrRelays: [], dictation: false, version: 't' });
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

  it('quick changes go one at a time, in the order pressed: the next waits for the last one’s answer', async () => {
    const answers: ((v: { apple: boolean; lightning: boolean }) => void)[] = [];
    const save = vi.fn(() => new Promise<{ apple: boolean; lightning: boolean }>((ok) => { answers.push(ok); }));
    const s = new Sources(storage(), () => true, save);
    s.fromServer(both);
    const first = s.set('apple', false), second = s.set('apple', true), third = s.set('lightning', false);
    await settle();
    expect(save).toHaveBeenCalledTimes(1); // only one on its way
    expect([s.apple, s.lightning]).toEqual([true, false]); // shown as pressed meanwhile
    answers[0]!({ apple: false, lightning: true });
    await first;
    await settle();
    expect(save.mock.calls).toEqual([[{ apple: false }], [{ apple: true }]]);
    answers[1]!({ apple: true, lightning: true });
    await second;
    await settle();
    answers[2]!({ apple: true, lightning: false });
    await third;
    expect(save.mock.calls).toEqual([[{ apple: false }], [{ apple: true }], [{ lightning: false }]]);
    expect([s.apple, s.lightning, s.failed]).toEqual([true, false, false]);
  });

  it('changes of different switches: each answer is shown as the server keeps both', async () => {
    let server = { ...both };
    const s = new Sources(storage(), () => true, async (change) => (server = { ...server, ...change }));
    s.fromServer(both);
    const a = s.set('lightning', false), b = s.set('apple', false), c = s.set('lightning', true);
    await Promise.all([a, b, c]);
    expect(server).toEqual({ apple: false, lightning: true });
    expect([s.apple, s.lightning]).toEqual([false, true]);
  });

  it('a change that can’t be saved shows what the server says it still keeps (from its refusal), and says so', async () => {
    let server = { apple: false, lightning: true };
    const s = new Sources(storage(), () => true, async (change) => {
      if (change.apple === false) {
        server = { ...server, lightning: false }; // meanwhile another tab switched Lightning off
        throw Object.assign(new Error('Couldn’t save that setting'), { switches: { ...server } });
      }
      return (server = { ...server, ...change });
    });
    s.fromServer(server);
    const on = s.set('apple', true), off = s.set('apple', false); // On saved, then Off refused
    await Promise.all([on, off]);
    expect(server).toEqual({ apple: true, lightning: false });
    expect([s.apple, s.lightning, s.failed]).toEqual([true, false, true]); // as the server has it, not the page's last copy
  });

  it('nothing is switched before the config is in, and only the config makes the switches known', async () => {
    const save = vi.fn(async (c: Partial<{ apple: boolean; lightning: boolean }>) => ({ apple: true, lightning: true, ...c }));
    const s = new Sources(storage(), () => true, save);
    await s.set('apple', false);
    expect(save).not.toHaveBeenCalled();
    expect(s.known).toBe(false);
    s.fromServer({ apple: false, lightning: true }, true);
    expect([s.known, s.unreadable, s.apple]).toEqual([true, true, false]);
    await s.set('apple', true);
    expect([s.apple, s.unreadable]).toEqual([true, false]); // saved over: no longer unreadable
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

describe('saving a switch', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('a refusal (500) is passed on with the switches the server says it still keeps', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Couldn’t save that setting', apple: true, lightning: false }), { status: 500 })));
    const e = await api.saveSource({ apple: false }).catch((err: unknown) => err) as { message: string; switches?: unknown };
    expect(e.message).toBe('Couldn’t save that setting');
    expect(e.switches).toEqual({ apple: true, lightning: false });
  });
  it('an answer without both switches is not taken as the server’s state', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })));
    const e = await api.saveSource({ apple: false }).catch((err: unknown) => err) as { switches?: unknown };
    expect(e.switches).toBeUndefined();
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

  it('the server didn’t answer at start: Search asks for its config again, and uses the switches it gives', async () => {
    const search = vi.spyOn(api, 'search').mockResolvedValue(APPLE);
    app.config = config(true);
    app.sources.known = false; // start-up's config failed (serverDown): nothing known
    const fetched = vi.spyOn(api, 'config').mockResolvedValue({ ...config(true), sources: { apple: true, lightning: false } });
    (app.router.current as { kept?: unknown }).kept = undefined;
    component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
    await settle();
    expect(fetched).toHaveBeenCalled();
    expect(search).toHaveBeenCalledWith('bitcoin', 'itunes'); // Lightning off, as the server said
    expect(byKey('search-off')).toBeNull();
    expect([app.sources.known, app.sources.lightning]).toEqual([true, false]);
  });

  it('the server still not answering: no source is asked, and Search says the server isn’t answering (not “off”)', async () => {
    const search = vi.spyOn(api, 'search').mockResolvedValue(APPLE);
    app.config = config(true);
    app.sources.known = false;
    vi.spyOn(api, 'config').mockRejectedValue(new Error('down'));
    (app.router.current as { kept?: unknown }).kept = undefined;
    component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
    await settle();
    expect(search).not.toHaveBeenCalled();
    expect(byKey('search-off')).toBeNull();
    expect(text()).toContain('The app’s server is not answering');
    app.sources.known = true;
  });

  it('the reviewer’s case: start-up config failed, a Settings press, then Search: the config is asked for and its switches and key used', async () => {
    const search = vi.spyOn(api, 'search').mockResolvedValue(LIGHTNING);
    const save = vi.spyOn(api, 'saveSource');
    app.config = config(false); // nothing known of the key either
    app.sources.known = false;
    const fetched = vi.spyOn(api, 'config').mockRejectedValue(new Error('down'));
    component = mount(Settings, { target: document.body });
    await settle();
    expect(fetched).toHaveBeenCalledTimes(1); // Settings asks on opening
    expect(byKey('src-unknown')).not.toBeNull();
    expect(byKey('src-apple')!.hasAttribute('disabled')).toBe(true);
    byKey('src-apple')!.click();
    await settle();
    expect(save).not.toHaveBeenCalled(); // no switch is changed before the config is in
    expect(app.sources.known).toBe(false);
    await unmount(component);
    component = null;
    // The server answers now: Apple off, Lightning on, with a key.
    fetched.mockResolvedValue({ ...config(true), sources: { apple: false, lightning: true } });
    (app.router.current as { kept?: unknown }).kept = undefined;
    component = mount(Search, { target: document.body, props: { query: 'bitcoin' } });
    await settle();
    expect(search).toHaveBeenCalledWith('bitcoin', 'podcastindex');
    expect([app.sources.known, app.sources.apple, app.sources.lightning, app.sources.lightningAvailable]).toEqual([true, false, true, true]);
  });

  it('Settings with the config not loaded: “Try again” asks for it there and then; the switches work once it is in', async () => {
    app.config = config(false);
    app.sources.known = false;
    const fetched = vi.spyOn(api, 'config').mockRejectedValue(new Error('down'));
    component = mount(Settings, { target: document.body });
    await settle();
    const retry = byKey('src-retry')!;
    expect(retry.hasAttribute('data-focusable')).toBe(true);
    retry.click();
    await settle();
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(byKey('src-retry')).not.toBeNull(); // still down
    fetched.mockResolvedValue({ ...config(true), sources: { apple: true, lightning: false } });
    byKey('src-retry')!.click();
    await settle();
    expect(byKey('src-retry')).toBeNull();
    expect(byKey('src-apple')!.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(byKey('src-apple')); // focus stays in Discovery
    expect(byKey('src-lightning')!.textContent).toBe('Off'); // the key is known now too
  });

  it('a slow retry keeps the focus on Try again (still focusable, presses ignored) while the OPML list arrives; then focus goes to Apple', async () => {
    app.config = config(false);
    app.sources.known = false;
    let files!: () => void;
    vi.spyOn(api, 'opmlFiles').mockImplementation(() => new Promise((ok) => { files = () => ok({ folder: '/x', files: ['a.opml'] }); }));
    let answer!: () => void;
    const fetched = vi.spyOn(api, 'config')
      .mockRejectedValueOnce(new Error('down'))
      .mockImplementation(() => new Promise((ok) => { answer = () => ok({ ...config(true), sources: { apple: true, lightning: false } }); }));
    component = mount(Settings, { target: document.body });
    await settle();
    const retry = byKey('src-retry')!;
    retry.focus();
    retry.click();
    await settle();
    expect(retry.hasAttribute('disabled')).toBe(false);
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(retry);
    retry.click(); // pressed again while asking: ignored
    await settle();
    expect(fetched).toHaveBeenCalledTimes(2);
    files(); // the OPML list arrives meanwhile
    await settle();
    expect(byKey('opml-a.opml')).not.toBeNull();
    expect(document.activeElement).toBe(retry);
    answer();
    await settle();
    expect(document.activeElement).toBe(byKey('src-apple'));
  });

  it('a slow retry never pulls focus out of a dialog opened meanwhile, nor from elsewhere on the page', async () => {
    app.config = config(false);
    app.sources.known = false;
    let answer!: () => void;
    vi.spyOn(api, 'config')
      .mockRejectedValueOnce(new Error('down')) // asked on opening: still down
      .mockImplementation(() => new Promise((ok) => { answer = () => ok({ ...config(true), sources: { apple: true, lightning: false } }); }));
    component = mount(Settings, { target: document.body });
    await settle();
    byKey('src-retry')!.focus();
    byKey('src-retry')!.click();
    // A dialog opens while the answer is on its way, with focus in it.
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    app.router.dialogs.push({ dialog: { kind: 'keyboard' } as never, returnFocus: null });
    answer();
    await settle();
    expect(app.sources.known).toBe(true);
    expect(document.activeElement).toBe(other);
    app.router.dialogs.length = 0;
    other.remove();
  });

  it('Settings says when the saved sources couldn’t be read (both off), until one is changed', async () => {
    app.config = { ...config(true), sources: { apple: false, lightning: false }, sourcesUnreadable: true };
    app.sources.fromServer(app.config.sources, true);
    vi.spyOn(api, 'saveSource').mockImplementation(async (c) => ({ apple: false, lightning: false, ...c }));
    component = mount(Settings, { target: document.body });
    await settle();
    expect(byKey('src-unreadable')!.textContent).toBe('Couldn’t read saved sources; both are off until you change them.');
    expect([byKey('src-apple')!.textContent, byKey('src-lightning')!.textContent]).toEqual(['Off', 'Off']);
    byKey('src-apple')!.click();
    await settle();
    expect(byKey('src-unreadable')).toBeNull();
    expect(app.sources.apple).toBe(true);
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
