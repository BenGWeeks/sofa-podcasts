/**
 * This version boosts by QR code only: the TV itself cannot pay, not with old settings, a saved
 * wallet, or a server that says otherwise.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every way into the wallet side, watched: none may even be made with WALLET off.
const made = vi.hoisted(() => ({ keyring: vi.fn(), keyFile: vi.fn(), walletFile: vi.fn(), nwc: vi.fn(), pairing: vi.fn() }));
vi.mock('../server/payments/keys.ts', async (original) => {
  const m = await original<typeof import('../server/payments/keys.ts')>();
  return { ...m, keyringKeys: (...a: Parameters<typeof m.keyringKeys>) => { made.keyring(...a); return m.keyringKeys(...a); }, fileKeys: (...a: Parameters<typeof m.fileKeys>) => { made.keyFile(...a); return m.fileKeys(...a); } };
});
vi.mock('../server/payments/wallet-file.ts', async (original) => {
  const m = await original<typeof import('../server/payments/wallet-file.ts')>();
  return { ...m, WalletFile: class extends m.WalletFile { static override open(...a: Parameters<typeof m.WalletFile.open>) { made.walletFile(...a); return super.open(...a); } } };
});
vi.mock('../server/payments/nwc-wallet.ts', async (original) => {
  const m = await original<typeof import('../server/payments/nwc-wallet.ts')>();
  return { ...m, NwcWallet: class extends m.NwcWallet { constructor(...a: ConstructorParameters<typeof m.NwcWallet>) { made.nwc(...a); super(...a); } } };
});
vi.mock('../server/payments/pairing.ts', async (original) => {
  const m = await original<typeof import('../server/payments/pairing.ts')>();
  return { ...m, WalletPairing: class extends m.WalletPairing { constructor(...a: ConstructorParameters<typeof m.WalletPairing>) { made.pairing(...a); super(...a); } } };
});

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

beforeEach(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(OLD)); for (const f of Object.values(made)) f.mockClear(); });

describe('QR boosts on, the wallet locked off, in this version', () => {
  it('by two constants in the source: QR boosts on, the wallet off', () => {
    expect(QR_BOOSTS).toBe(true);
    expect(WALLET).toBe(false);
  });

  const WALLET_PATHS = [['GET', '/api/wallet'], ['DELETE', '/api/wallet'], ['POST', '/api/wallet/pairing'], ['DELETE', '/api/wallet/pairing?session=x'], ['POST', '/api/wallet/pairing/renew'], ['POST', '/api/wallet/settings'], ['GET', '/api/wallet/env'], ['POST', '/api/boost/prepare'], ['POST', '/api/boost/confirm'], ['POST', '/api/boost/cancel'], ['POST', '/api/boost/resolve'], ['POST', '/api/boost/recent']];
  const nothingOfTheWallet = (files: string[]) => {
    expect(files).toEqual([]); // no wallet.json, key file or lock
    expect(made.keyring).not.toHaveBeenCalled();
    expect(made.keyFile).not.toHaveBeenCalled();
    expect(made.walletFile).not.toHaveBeenCalled();
    expect(made.nwc).not.toHaveBeenCalled();
    expect(made.pairing).not.toHaveBeenCalled();
  };
  const QR_PATHS = [['POST', '/api/qr/invoice'], ['GET', '/api/qr/paid?id=none']];
  async function statuses(features: { qrBoosts: boolean; wallet: boolean } | undefined, paths: string[][], paymentFakes?: Parameters<typeof createApi>[0]['paymentFakes']) {
    const dir = mkdtempSync(join(tmpdir(), 'sofa-lock-'));
    const fetched: string[] = [];
    try {
      const env = { port: 5177, country: 'gb', dailyBudgetSats: 1000, nostrRelays: [], dataDir: dir, sofaSocket: null, walletPairingPort: 1 };
      const api = createApi({ env, version: 't', allowedHosts: () => ['127.0.0.1:5177'], features, paymentFakes, fetchText: async (url) => { fetched.push(url); throw new Error('offline'); } });
      const out: Record<string, number> = {};
      const replies: Record<string, unknown> = {};
      for (const [method, url] of paths) {
        let status = 0, sent = '';
        const res = { set statusCode(v: number) { status = v; }, setHeader: () => undefined, end: (data?: string | Buffer) => { sent = data === undefined ? '' : String(data); } };
        // A body as a real request gives it (Buffers): a boost with no value block.
        const body = method === 'GET' ? [] : [Buffer.from('{"sats":100,"value":null}')];
        await api(Object.assign(body.values(), { method, url, headers: { host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' } }) as never, res as never);
        out[`${method} ${url}`] = status;
        try { replies[`${method} ${url}`] = JSON.parse(sent); } catch { replies[`${method} ${url}`] = sent; }
      }
      api.close();
      return { out, replies, files: readdirSync(dir), fetched };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('as built (shared/features.ts): the QR routes, and no wallet, boost, pairing or NWC route; no wallet file or keyring', async () => {
    const { out, replies, files, fetched } = await statuses(undefined, [...WALLET_PATHS, ...QR_PATHS]);
    for (const [method, url] of WALLET_PATHS) expect(out[`${method} ${url}`], url).toBeGreaterThanOrEqual(404);
    // There, and its own validation reached: the body was read, and a show with no value block refused.
    expect(out['POST /api/qr/invoice']).toBe(400);
    expect(replies['POST /api/qr/invoice']).toEqual({ error: 'This episode does not take Lightning payments', needsWallet: false });
    expect(out['GET /api/qr/paid?id=none']).toBe(200);
    expect(replies['GET /api/qr/paid?id=none']).toEqual({ paid: null });
    for (const [method, url] of WALLET_PATHS) expect(JSON.stringify(replies[`${method} ${url}`]), url).not.toMatch(/walletconnect|configured|enabled/);
    nothingOfTheWallet(files);
    expect(fetched).toEqual([]);
  });

  it('a build with both off: no payment paths at all, and still nothing of the wallet', async () => {
    const { out, files, fetched } = await statuses({ qrBoosts: false, wallet: false }, [...WALLET_PATHS, ...QR_PATHS]);
    for (const [path, status] of Object.entries(out)) expect(status, path).toBeGreaterThanOrEqual(404);
    nothingOfTheWallet(files);
    expect(fetched).toEqual([]);
  });

  it('the watch works: with the wallet unlocked (tests only, a fake keyring), the wallet side is made', async () => {
    let key: Buffer | null = null;
    const keyring = { kind: 'keyring' as const, get: async () => key, create: async () => (key = Buffer.alloc(32, 7)), forget: async () => { key = null; } };
    const { out } = await statuses({ qrBoosts: true, wallet: true }, [['GET', '/api/wallet']], { keyring, newWallet: () => new MockWallet() });
    expect(out['GET /api/wallet']).toBe(200);
    expect(made.walletFile).toHaveBeenCalled();
    expect(made.keyFile).toHaveBeenCalled();
    expect(made.keyring).not.toHaveBeenCalled(); // the fake was used: the real keyring is never touched here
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
