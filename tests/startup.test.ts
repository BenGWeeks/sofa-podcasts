// The app through a start without a network, and through being hidden. Nothing real is contacted.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { memoryKV } from '../src/lib/kv.ts';
import { parseFeed } from '../src/lib/feed/parse.ts';

const kv = memoryKV();
vi.mock('../src/lib/kv.ts', async (original) => ({ ...(await original<object>()), idbKV: () => kv }));
const FEED = 'https://example.com/feed';
const RSS = '<rss version="2.0"><channel><title>The Show https://example.com/me/abc</title><link>https://example.com/show</link><item><title>One example.com/me/abc</title><guid>https://example.com/e/1</guid><link>https://example.com/me/abc/1</link><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item></channel></rss>';

let up: boolean, fetched: number;
beforeEach(() => {
  vi.useFakeTimers();
  up = false; fetched = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.startsWith('/api/config')) return new Response(JSON.stringify({ discovery: 'itunes', nostrRelays: [], envWallet: false, mockWallet: false, defaultDailyBudgetSats: 0, dictation: false, version: 't' }));
    if (path.startsWith('/api/fetch')) fetched++;
    return up ? new Response(RSS) : new Response('{"error":"Could not fetch that"}', { status: 502 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('feeds that fail at start-up are asked for again after a minute, then less often, said once; and the place reached is saved when hidden or paused', async () => {
  const { show, episodes } = parseFeed(RSS, FEED);
  await kv.change({ shows: { [FEED]: show }, [`episodes:${FEED}`]: [] });
  const { app } = await import('../src/lib/app.svelte.ts');
  await app.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetched).toBe(1);
  expect(app.library.stale[FEED]).toBe(true);
  const said = app.toasts.length;
  await vi.advanceTimersByTimeAsync(59_000);
  expect(fetched).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetched).toBe(2);
  expect(said).toBe(1);
  expect(app.toasts).toHaveLength(0); // the first has gone, and no second came
  up = true;
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(fetched).toBe(3);
  expect(app.library.stale).toEqual({});
  expect(app.library.episodes[FEED]).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(fetched).toBe(3); // back to every half hour

  const media = Object.assign(new EventTarget(), { src: '', currentTime: 0, duration: 3600, paused: true, error: null, playbackRate: 1, defaultPlaybackRate: 1, play: async () => { media.dispatchEvent(new Event('play')); }, pause: () => media.dispatchEvent(new Event('pause')) });
  app.player.attach(media as unknown as HTMLMediaElement);
  // “Now listening” is posted by itself: from any feed, names only, never an address.
  const posted = vi.spyOn(app.nostr, 'publish').mockResolvedValue({ event: {} as never, result: { ok: ['r'], failed: [] } });
  app.nostr.adopt({} as never, { clientSecret: '', bunker: { pubkey: '', relays: [], secret: null }, userPubkey: '' });
  app.nostr.approve();
  app.nostr.setShareStatus(true);
  await app.player.play(episodes[0]!, show);
  media.dispatchEvent(new Event('loadedmetadata'));
  media.paused = false;
  media.dispatchEvent(new Event('timeupdate'));
  media.paused = true;
  await vi.advanceTimersByTimeAsync(0);
  expect(posted).toHaveBeenCalledTimes(1);
  expect(posted.mock.calls[0]![0]).toMatchObject({ kind: 30315, content: 'One – The Show' });
  expect(posted.mock.calls[0]![0].tags.map(([name]) => name)).toEqual(['d', 'expiration']);
  app.nostr.setShareStatus(false);
  const saved = async () => (await kv.get<{ position: number }>(`progress:${episodes[0]!.id}`))?.position;
  media.currentTime = 100;
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  expect(await saved()).toBe(100);
  media.currentTime = 200;
  dispatchEvent(new Event('pagehide'));
  await Promise.resolve();
  expect(await saved()).toBe(200);
  media.currentTime = 300;
  app.player.pause();
  await Promise.resolve();
  expect(await saved()).toBe(300);
});
