/** This version cannot pay: not with old settings, a saved wallet, or a server that says otherwise. */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QR_BOOSTS, WALLET } from '../shared/features.ts';
import { createApi } from '../server/api.ts';
import { MockWallet } from '../server/payments/mock-wallet.ts';
import { PaymentService } from '../server/payments/service.ts';
import { memoryStateStore } from '../server/payments/state.ts';
import { STORAGE_KEY, forgetBrowserPayments } from '../src/lib/payments/legacy.ts';
import type { Episode, Show } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';

const NWC = `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example.com&secret=${'b'.repeat(64)}`;
const value: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const meta = { podcast: 'Show', episode: 'One', feedUrl: 'https://example.com/feed' };
/** Everything an earlier version could have left behind: payments on, a wallet, streaming chosen. */
const OLD = { paymentsEnabled: true, dailyBudgetSats: 100_000, satsPerMinute: 100, streamingShows: ['https://example.com/feed'], nwcUrl: NWC, ledger: { day: '', spentSats: 0 } };

beforeEach(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(OLD)); });

describe('payments are locked off in this version', () => {
  it('by two constants in the source, both off', () => {
    expect(QR_BOOSTS).toBe(false);
    expect(WALLET).toBe(false);
  });

  const WALLET_PATHS = [['GET', '/api/wallet'], ['DELETE', '/api/wallet'], ['POST', '/api/wallet/pairing'], ['POST', '/api/wallet/pairing/renew'], ['POST', '/api/wallet/settings'], ['POST', '/api/boost/prepare'], ['POST', '/api/boost/confirm']];
  const QR_PATHS = [['POST', '/api/qr/invoice'], ['GET', '/api/qr/paid']];
  async function statuses(features: { qrBoosts: boolean; wallet: boolean } | undefined, paths: string[][]) {
    const dir = mkdtempSync(join(tmpdir(), 'sofa-lock-'));
    const fetched: string[] = [];
    try {
      const env = { port: 5177, country: 'gb', dailyBudgetSats: 1000, nostrRelays: [], dataDir: dir, sofaSocket: null, walletPairingPort: 1 };
      const api = createApi({ env, version: 't', allowedHosts: () => ['127.0.0.1:5177'], features, fetchText: async (url) => { fetched.push(url); throw new Error('offline'); } });
      const out: Record<string, number> = {};
      for (const [method, url] of paths) {
        let status = 0;
        const res = { set statusCode(v: number) { status = v; }, setHeader: () => undefined, end: () => undefined };
        const body = method === 'GET' ? [] : ['{"sats":100,"value":null}'];
        await api(Object.assign(body.values(), { method, url, headers: { host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' } }) as never, res as never);
        out[`${method} ${url}`] = status;
      }
      api.close();
      return { out, files: readdirSync(dir), fetched };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('both off: the server has no payment paths and reads no wallet file', async () => {
    const { out, files, fetched } = await statuses(undefined, [...WALLET_PATHS, ...QR_PATHS]);
    for (const [path, status] of Object.entries(out)) expect(status, path).toBeGreaterThanOrEqual(404);
    expect(files).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it('QR boosts alone: the QR routes, and no wallet, pairing or NWC route; no wallet file or keyring', async () => {
    const { out, files } = await statuses({ qrBoosts: true, wallet: false }, [...WALLET_PATHS, ...QR_PATHS]);
    for (const [method, url] of WALLET_PATHS) expect(out[`${method} ${url}`], url).toBeGreaterThanOrEqual(404);
    expect(out['POST /api/qr/invoice']).toBe(400); // there, and refusing a show with no value block
    expect(out['GET /api/qr/paid']).toBe(200);
    expect(files).toEqual([]);
  });

  it('even with a wallet, the service refuses everything and calls nothing', async () => {
    const wallet = new MockWallet();
    const getJson = vi.fn();
    const service = new PaymentService({ state: memoryStateStore(OLD), wallet: () => ({ label: 'x', keptIn: 'file', generation: 1, open: async () => wallet }), defaultDailyBudget: 1000, getJson, appVersion: 't' });
    expect(WALLET).toBe(false); // the service reads it
    expect(service.status()).toMatchObject({ enabled: false });
    await expect(service.prepareBoost({ sats: 100, value, meta })).rejects.toThrow(/cannot make payments/);
    await expect(service.confirm('id-1')).rejects.toThrow(/cannot make payments/);
    expect(() => service.updateSettings({ enabled: true })).toThrow(/cannot make payments/);
    expect(wallet.calls).toHaveLength(0);
    expect(getJson).not.toHaveBeenCalled();
  });

  it('whatever an earlier version saved in the browser is deleted, whatever shape it is in', () => {
    for (const odd of [JSON.stringify(OLD), JSON.stringify({ nwcUrl: 'b'.repeat(5000) }), `{"nwcUrl":"${NWC}`]) {
      localStorage.setItem(STORAGE_KEY, odd);
      forgetBrowserPayments(localStorage);
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    }
  });

  it('the whole app, started with those settings and a server offering a wallet, opens no connection and pays nothing', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(/wallet|boost|stream|qr/.test(url) ? { configured: true, enabled: true, streamingShows: ['https://example.com/feed'], url: NWC } : { discovery: 'itunes', nostrRelays: [], version: 't' }));
    }));
    const sockets = vi.fn();
    vi.stubGlobal('WebSocket', sockets);
    vi.doMock('../src/lib/kv.ts', async (original) => { const kv = await original<typeof import('../src/lib/kv.ts')>(); return { ...kv, idbKV: () => kv.memoryKV() }; });
    const { app } = await import('../src/lib/app.svelte.ts');
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/walletconnect|bbbb/);
    await app.start();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(app.wallet).toMatchObject({ configured: false, enabled: false });

    // Listen to a show an earlier version was streaming to, for a quarter of an hour.
    const show = { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', author: '', image: '', description: '', link: '', value } as Show;
    const episode = { id: 'e', showKey: show.key, guid: 'e', title: 'One', description: '', pubDate: 0, duration: 3600, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
    const media = Object.assign(new EventTarget(), { src: '', currentTime: 0, duration: 3600, paused: true, error: null, playbackRate: 1, defaultPlaybackRate: 1, readyState: 0, play: async () => { media.paused = false; }, pause: () => { media.paused = true; media.dispatchEvent(new Event('pause')); } });
    app.player.attach(media as unknown as HTMLMediaElement);
    await app.player.play(episode, show);
    media.dispatchEvent(new Event('loadedmetadata'));
    for (let s = 0; s < 900; s += 5) { vi.advanceTimersByTime(5000); media.currentTime = s; media.dispatchEvent(new Event('timeupdate')); }
    media.pause();
    expect(app.player.position).toBeGreaterThan(800);
    await expect(app.prepareBoost({ sats: 100, value, meta })).rejects.toThrow(/cannot pay from a wallet/);
    await expect(app.confirmBoost('id-1')).rejects.toThrow(/cannot pay from a wallet/);
    await app.refreshWallet();
    expect(asked.filter((u) => /wallet|boost|stream|qr/.test(u))).toEqual([]);
    expect(sockets).not.toHaveBeenCalled();
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/walletconnect|bbbb/);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
