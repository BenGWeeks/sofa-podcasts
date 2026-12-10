/** This version cannot pay: not with old settings, a saved wallet, or a server that says otherwise. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYMENTS } from '../shared/features.ts';
import { MockWallet } from '../src/lib/payments/mock-wallet.ts';
import { PaymentService } from '../src/lib/payments/service.ts';
import { STORAGE_KEY, storageStateStore } from '../src/lib/payments/state.ts';
import { WalletSource } from '../src/lib/payments/wallet-source.ts';
import type { Episode, Show } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';

const NWC = `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example.com&secret=${'b'.repeat(64)}`;
const value: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const meta = { podcast: 'Show', episode: 'One', feedUrl: 'https://example.com/feed' };
/** Everything an earlier version could have left behind: payments on, a wallet, streaming chosen. */
const OLD = { paymentsEnabled: true, dailyBudgetSats: 100_000, satsPerMinute: 100, streamingShows: ['https://example.com/feed'], nwcUrl: NWC, ledger: { day: '', spentSats: 0 } };

beforeEach(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(OLD)); });

describe('payments are locked off in this version', () => {
  it('by a constant in the source', () => expect(PAYMENTS).toBe(false));

  it('no wallet is handed out: not a saved one, one from .env, or the pretend one', () => {
    const source = new WalletSource(storageStateStore(localStorage));
    source.setEnvConnection(NWC);
    expect(source.current()).toEqual({ wallet: null, source: null, label: null });
    source.useMock(true);
    expect(source.current().wallet).toBeNull();
  });

  it('even with a wallet, the service refuses everything and calls nothing', async () => {
    const wallet = new MockWallet();
    const getJson = vi.fn();
    const service = new PaymentService({ state: storageStateStore(localStorage), wallet: () => ({ wallet, source: 'mock', label: 'x' }), defaultDailyBudget: 1000, getJson, appVersion: 't' });
    expect(service.status()).toMatchObject({ enabled: false, streamingShows: [] });
    expect(() => service.prepareBoost({ sats: 100, value, meta })).toThrow(/cannot make payments/);
    await expect(service.confirm('id-1')).rejects.toThrow(/cannot make payments/);
    await expect(service.stream({ showKey: 'https://example.com/feed', minutes: 5, value, meta })).rejects.toThrow(/cannot make payments/);
    expect(() => service.updateSettings({ enabled: true })).toThrow(/cannot make payments/);
    expect(() => service.setStreaming('https://example.com/feed', true)).toThrow(/cannot make payments/);
    expect(wallet.calls).toHaveLength(0);
    expect(getJson).not.toHaveBeenCalled();
  });

  it('the whole app, started with those settings and a server offering a wallet, opens no connection and pays nothing', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(url.includes('wallet') ? { url: NWC } : { discovery: 'itunes', nostrRelays: [], envWallet: true, mockWallet: true, defaultDailyBudgetSats: 1000, version: 't' }));
    }));
    const sockets = vi.fn();
    vi.stubGlobal('WebSocket', sockets);
    vi.doMock('../src/lib/kv.ts', async (original) => { const kv = await original<typeof import('../src/lib/kv.ts')>(); return { ...kv, idbKV: () => kv.memoryKV() }; });
    const { app } = await import('../src/lib/app.svelte.ts');
    await app.start();
    expect(app.config.envWallet).toBe(true);
    expect(app.wallet).toMatchObject({ configured: false, enabled: false, streamingShows: [] });

    // Listen to a show it was streaming to, well past a batch.
    const show = { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', author: '', image: '', description: '', link: '', value } as Show;
    const episode = { id: 'e', showKey: show.key, guid: 'e', title: 'One', description: '', pubDate: 0, duration: 3600, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
    const media = Object.assign(new EventTarget(), { src: '', currentTime: 0, duration: 3600, paused: true, error: null, playbackRate: 1, defaultPlaybackRate: 1, readyState: 0, play: async () => { media.paused = false; }, pause: () => { media.paused = true; media.dispatchEvent(new Event('pause')); } });
    const stream = vi.spyOn(app.payments, 'stream');
    app.player.attach(media as unknown as HTMLMediaElement);
    await app.player.play(episode, show);
    media.dispatchEvent(new Event('loadedmetadata'));
    for (let s = 0; s < 900; s += 5) { vi.advanceTimersByTime(5000); media.currentTime = s; media.dispatchEvent(new Event('timeupdate')); }
    media.pause();
    expect(app.player.position).toBeGreaterThan(800);
    expect(stream).not.toHaveBeenCalled();
    expect(() => app.prepareBoost({ sats: 100, value, meta })).toThrow(/cannot make payments/);
    expect(asked.filter((u) => u.includes('wallet'))).toEqual([]);
    expect(sockets).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
