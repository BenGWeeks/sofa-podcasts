// Home's rows from Nostr on screen, in the whole app: where they are, what a tile says, and where
// OK goes. The rows' contents are set directly (what is read is tests/nostr-home.test.ts).
import { flushSync, mount, unmount } from 'svelte';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NostrEpisode } from '../src/lib/nostr-home.svelte.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const FEED = 'https://feeds.example.com/show';
const RSS = `<rss version="2.0"><channel><title>The Show</title><item><title>The One</title><guid>ep-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item><item><title>Another</title><guid>ep-2</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
vi.stubGlobal('fetch', (path: string) => {
  const url = new URL(path, 'http://app');
  // Podcast Index can be asked (the rows show only then); it knows nothing here.
  if (url.pathname === '/api/config') return Promise.resolve(new Response(JSON.stringify({ discovery: 'podcastindex', sources: { apple: false, lightning: true }, nostrRelays: [], dictation: false, version: 't' })));
  if (url.pathname === '/api/lightning') return Promise.resolve(new Response(JSON.stringify({ results: [] })));
  if (url.pathname === '/api/fetch') return Promise.resolve(new Response(RSS));
  return Promise.resolve(new Response('{}', { status: 404 }));
});
// No relay is ever reached: every connection fails at once.
vi.stubGlobal('WebSocket', class { readyState = 3; onerror: ((e: unknown) => void) | null = null; constructor() { queueMicrotask(() => this.onerror?.({})); } send() {} close() {} });
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
const rect = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
Element.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
Element.prototype.scrollTo = Element.prototype.scrollBy = () => undefined;
HTMLMediaElement.prototype.play = async () => undefined;
HTMLMediaElement.prototype.pause = HTMLMediaElement.prototype.load = () => undefined;

const { app } = await import('../src/lib/app.svelte.ts');
const { nostrHome } = await import('../src/ui/nostr-home.ts');
const { comments } = await import('../src/ui/comments.ts');
const App = (await import('../src/ui/App.svelte')).default;
let component: Record<string, unknown>;
const settle = async (ms = 80) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };

const ME = 'a'.repeat(64);
const episode = (item: string, extra: Partial<NostrEpisode> = {}): NostrEpisode => ({
  key: `guid:${item}`, feedUrl: FEED, showGuid: 'aaaaaaaa-1111-5111-8111-111111111111', showTitle: 'The Show', image: '', itemGuid: item, title: item === 'ep-1' ? 'The One' : 'Another',
  count: 3, latest: 1, people: [{ pubkey: 'b'.repeat(64), author: { name: 'Friend <b>bold</b>', picture: '' } }], ...extra,
});

beforeAll(async () => {
  component = mount(App, { target: document.body });
  await settle(300);
});
afterAll(() => unmount(component));

describe('Home’s rows from Nostr', () => {
  it('On Nostr now: the episode and its comment count; From people you follow only when signed in', async () => {
    nostrHome.everyone = [episode('ep-1'), episode('ep-2', { count: 1 })];
    nostrHome.friends = [episode('ep-1')];
    nostrHome.friendsOf = ME;
    await settle();
    const now = document.querySelector('[data-row="nostr-now"]')!;
    expect(now.querySelector('h2')!.textContent).toBe('On Nostr now');
    expect([...now.querySelectorAll('[data-focusable]')].map((t) => `${t.querySelector('.t')!.textContent} / ${t.querySelector('.s')!.textContent}`)).toEqual(['The One / 3 comments', 'Another / 1 comment']);
    expect(document.querySelector('[data-row="nostr-follows"]')).toBeNull(); // signed out
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle(); // its own look (no relays here: nothing) is over
    nostrHome.friends = [episode('ep-1')];
    nostrHome.friendsOf = ME;
    await settle();
    const follows = document.querySelector('[data-row="nostr-follows"]')!;
    expect(follows.querySelector('h2')!.textContent).toBe('From people you follow');
    expect(follows.textContent).toContain('Friend <b>bold</b>'); // plain text
    expect(follows.querySelector('b')).toBeNull();
    app.unpairNostr();
    await settle();
    expect(document.querySelector('[data-row="nostr-follows"]')).toBeNull();
  });

  it('switched off: no row', async () => {
    nostrHome.everyone = [episode('ep-1')];
    comments.setEnabled(false);
    await settle();
    expect(document.querySelector('[data-row="nostr-now"]')).toBeNull();
    comments.setEnabled(true);
    await settle();
    expect(document.querySelector('[data-row="nostr-now"]')).not.toBeNull();
  });

  it('OK on a tile opens the show and the episode itself', async () => {
    nostrHome.everyone = [episode('ep-2', { count: 1 })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-2"]')!.click();
    await settle(200);
    expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: FEED });
    const top = app.router.dialogs.at(-1)!.dialog;
    expect(top.kind).toBe('episode');
    expect(top.kind === 'episode' && top.episode.title).toBe('Another');
    expect(comments.isListed(FEED)).toBe(true); // named by a directory: a public show
  });
});
