// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { sha256, signedInvoice } from './invoice-fixtures.ts';
import { metadataFor } from './lnurl-fixtures.ts';
import { createApi, isOwnRequest } from '../server/api.ts';
import { Discovery, fromItunes, fromPodcastIndex, podcastIndexHeaders } from '../server/discovery.ts';
import { loadEnv, parseDotEnv, type Env } from '../server/env.ts';
import { redact, registerSecret } from '../server/log.ts';
import { safeFetchText, type PinnedRequest } from '../server/safe-fetch.ts';

const HOSTS = ['127.0.0.1:5177', 'localhost:5177'];
const req = (headers: Record<string, string>, method = 'GET', url = '/api/config') => ({ headers, method, url }) as unknown as IncomingMessage;

function fakeRes() {
  const out = { status: 0, headers: {} as Record<string, string>, body: '' };
  const res = {
    set statusCode(v: number) { out.status = v; },
    setHeader: (k: string, v: string) => { out.headers[k] = v; },
    end: (b?: string) => { out.body = b ?? ''; },
  } as unknown as ServerResponse;
  return { res, out };
}

const env: Env = { port: 5177, country: 'gb', dailyBudgetSats: 1000, nostrRelays: ['wss://relay.example.com'], dataDir: '/nonexistent', sofaSocket: null };

describe('who may call the API', () => {
  it('needs our host, our origin and our header', () => {
    expect(isOwnRequest(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(true);
    expect(isOwnRequest(req({ host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(true);
    expect(isOwnRequest(req({ host: '127.0.0.1:5177' }), HOSTS)).toBe(false);
    expect(isOwnRequest(req({ host: 'evil.example:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(false);
    expect(isOwnRequest(req({ host: '127.0.0.1:5177', origin: 'https://evil.example', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(false);
    // The origin is exactly http:// and this Host: another allowed name for the server isn't enough.
    expect(isOwnRequest(req({ host: '127.0.0.1:5177', origin: 'http://localhost:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(false);
    expect(isOwnRequest(req({ host: 'localhost:5177', origin: 'http://localhost:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(true);
    expect(isOwnRequest(req({ host: '127.0.0.1:5177', origin: 'https://127.0.0.1:5177', 'x-sofa-podcasts': '1' }), HOSTS)).toBe(false);
  });

  it('refuses other sites and other methods', async () => {
    const api = createApi({ env, version: 't', allowedHosts: () => HOSTS });
    const a = fakeRes();
    await api(req({ host: '127.0.0.1:5177', origin: 'https://evil.example', 'x-sofa-podcasts': '1' }, 'GET', '/api/search?q=x'), a.res);
    expect(a.out.status).toBe(403);
    expect(a.out.body).not.toContain('walletconnect');
    const b = fakeRes();
    await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'POST', '/api/config'), b.res);
    expect(b.out.status).toBe(405);
  });

  it('serves config without secrets', async () => {
    const api = createApi({ env: { ...env, podcastIndexKey: 'KEY12345', podcastIndexSecret: 'SECRET12345' }, version: '1', allowedHosts: () => HOSTS });
    const { res, out } = fakeRes();
    expect(await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }), res)).toBe(true);
    expect(JSON.parse(out.body)).toMatchObject({ discovery: 'podcastindex', version: '1' });
    expect(out.body).not.toContain('SECRET12345');
    expect(out.body).not.toContain('walletconnect');
  });

  it('has the QR boost endpoints and no wallet or boost endpoint (the wallet is locked off), and does not read the wallet settings', async () => {
    const ask = async (method: string, path: string) => {
      const reply = fakeRes();
      await createApi({ env, version: 't', allowedHosts: () => HOSTS })(req({ host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' }, method, path), reply.res);
      return reply.out.status;
    };
    for (const [method, path] of [['GET', '/api/wallet'], ['POST', '/api/wallet/pairing'], ['POST', '/api/wallet/settings'], ['GET', '/api/wallet/env'], ['POST', '/api/boost/prepare'], ['POST', '/api/boost/confirm'], ['POST', '/api/boost/recent']] as const) {
      expect(await ask(method, path), path).toBe(method === 'GET' ? 404 : 405);
    }
    expect(await ask('GET', '/api/qr/paid?id=x')).toBe(200);
    expect(await ask('GET', '/api/qr/invoice')).toBe(405); // there: POST only
    expect(await ask('GET', '/api/qr/zap-target')).toBe(405); // ZAPS on: there, POST only
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '9000' })).toMatchObject({ walletPairingPort: undefined });
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '9000' }, true)).toMatchObject({ walletPairingPort: 9000 });
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '80' }, true)).toMatchObject({ walletPairingPort: undefined });
  });

  it('has the zap target endpoint only with ZAPS on (and QR boosts)', async () => {
    const ask = async (features: { qrBoosts: boolean; wallet: boolean; zaps?: boolean }) => {
      const reply = fakeRes();
      await createApi({ env, version: 't', allowedHosts: () => HOSTS, features })(req({ host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', '/api/qr/zap-target'), reply.res);
      return reply.out.status;
    };
    expect(await ask({ qrBoosts: true, wallet: false, zaps: true })).toBe(405); // there: POST only
    expect(await ask({ qrBoosts: true, wallet: false, zaps: false })).toBe(404);
    expect(await ask({ qrBoosts: true, wallet: false })).toBe(404);
    expect(await ask({ qrBoosts: false, wallet: false, zaps: true })).toBe(404); // no QR boosts, no zaps
  });

  it('the zap target’s NIP-05 lookup is asked with no redirects; the LNURL one may follow them (checked)', async () => {
    const [recipient, receipts] = [getPublicKey(generateSecretKey()), getPublicKey(generateSecretKey())];
    const fetchText = vi.fn(async (url: string, _options?: Record<string, unknown>) => {
      const body = url.includes('/.well-known/lnurlp/')
        ? { tag: 'payRequest', callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]', allowsNostr: true, nostrPubkey: receipts }
        : { names: { alice: recipient } };
      return { status: 200, contentType: 'application/json', body: JSON.stringify(body), finalUrl: url };
    });
    const value = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 100, fee: false }] };
    const body = Buffer.from(JSON.stringify({ value }));
    const request = Object.assign(Readable.from([body]), { headers: { host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1', 'content-type': 'application/json', 'content-length': String(body.length) }, method: 'POST', url: '/api/qr/zap-target' }) as unknown as IncomingMessage;
    const reply = fakeRes();
    await createApi({ env, version: 't', allowedHosts: () => HOSTS, features: { qrBoosts: true, wallet: false, zaps: true }, fetchText: fetchText as never })(request, reply.res);
    expect(JSON.parse(reply.out.body)).toEqual({ target: { pubkey: recipient, address: 'alice@pay.example.com' } });
    const calls = Object.fromEntries(fetchText.mock.calls.map(([url, options]) => [new URL(url).pathname, options?.noRedirects ?? false]));
    expect(calls).toEqual({ '/.well-known/lnurlp/alice': false, '/.well-known/nostr.json': true });
  });

  it('a Lightning address answer counts only with a 2xx status: a 503 with a NIP-05 key in it, or a pay request, gives no zap target', async () => {
    const [recipient, receipts] = [getPublicKey(generateSecretKey()), getPublicKey(generateSecretKey())];
    const target = async (failing: string) => {
      const fetchText = vi.fn(async (url: string) => {
        const lnurlp = url.includes('/.well-known/lnurlp/');
        const body = lnurlp
          ? { tag: 'payRequest', callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e9, metadata: '[]', allowsNostr: true, nostrPubkey: receipts }
          : { names: { alice: recipient } };
        return { status: url.includes(failing) ? 503 : 200, contentType: 'application/json', body: JSON.stringify(body), finalUrl: url };
      });
      const value = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 100, fee: false }] };
      const body = Buffer.from(JSON.stringify({ value }));
      const request = Object.assign(Readable.from([body]), { headers: { host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1', 'content-length': String(body.length) }, method: 'POST', url: '/api/qr/zap-target' }) as unknown as IncomingMessage;
      const reply = fakeRes();
      await createApi({ env, version: 't', allowedHosts: () => HOSTS, features: { qrBoosts: true, wallet: false, zaps: true }, fetchText: fetchText as never })(request, reply.res);
      return (JSON.parse(reply.out.body) as { target: unknown }).target;
    };
    expect(await target('nothing fails')).toEqual({ pubkey: recipient, address: 'alice@pay.example.com' });
    expect(await target('/.well-known/nostr.json')).toBeNull();
    expect(await target('/.well-known/lnurlp/')).toBeNull();
  });

  describe('a Lightning address answer counts only with a 2xx status (every caller)', () => {
    const ADDRESS = 'alice@pay.example.com';
    const value = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: ADDRESS, split: 100, fee: false }] };
    /** The API, with a recipient whose answers come with `status(url)`; every URL asked, in order. */
    function recipient(status: (url: string) => number) {
      const asked: string[] = [];
      const metadata = metadataFor(ADDRESS);
      let made: { invoice: string; preimage: string } | null = null;
      const fetchText = vi.fn(async (url: string) => {
        asked.push(new URL(url).pathname);
        let body: unknown;
        if (url.includes('/.well-known/lnurlp/')) body = { tag: 'payRequest', callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e9, metadata };
        else if (url.startsWith('https://pay.example.com/cb')) {
          made = signedInvoice({ amount: '10u', timestamp: Math.floor(Date.now() / 1000), expiry: 600, descriptionHash: sha256(metadata) });
          body = { pr: made.invoice, verify: 'https://pay.example.com/verify/1' };
        } else body = { status: 'OK', settled: true, preimage: made!.preimage };
        return { status: status(url), contentType: 'application/json', body: JSON.stringify(body), finalUrl: url };
      });
      const api = createApi({ env, version: 't', allowedHosts: () => HOSTS, features: { qrBoosts: true, wallet: false }, fetchText: fetchText as never, paymentFakes: { clockSynced: async () => true } });
      const call = async (method: string, path: string, json?: unknown) => {
        const body = Buffer.from(json === undefined ? '' : JSON.stringify(json));
        const request = Object.assign(Readable.from(json === undefined ? [] : [body]), { headers: { host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1', 'content-length': String(body.length) }, method, url: path }) as unknown as IncomingMessage;
        const reply = fakeRes();
        await api(request, reply.res);
        return { status: reply.out.status, body: JSON.parse(reply.out.body || 'null') as Record<string, unknown> };
      };
      const invoice = () => call('POST', '/api/qr/invoice', { sats: 1000, message: '', value });
      return { asked, invoice, paid: (id: unknown) => call('GET', `/api/qr/paid?id=${String(id)}`) };
    }

    it('all 200: a QR code, and paid when the recipient proves it', async () => {
      const r = recipient(() => 200);
      const got = await r.invoice();
      expect(got.status).toBe(200);
      expect((await r.paid(got.body.id)).body).toEqual({ paid: true });
    });
    it('LNURL pay request 503: no QR code, and the callback is never asked', async () => {
      const r = recipient((url) => (url.includes('/lnurlp/') ? 503 : 200));
      expect((await r.invoice()).status).toBe(400);
      expect(r.asked).toEqual(['/.well-known/lnurlp/alice']);
    });
    it('callback 503, even with an invoice in it: no QR code', async () => {
      const r = recipient((url) => (url.includes('/cb') ? 503 : 200));
      const got = await r.invoice();
      expect(got.status).toBe(400);
      expect(got.body).not.toHaveProperty('invoice');
    });
    it('LUD-21 503, even saying settled with the right preimage: paid unknown (asked again later)', async () => {
      const r = recipient((url) => (url.includes('/verify/') ? 503 : 200));
      const got = await r.invoice();
      expect(got.status).toBe(200);
      expect(await r.paid(got.body.id)).toEqual({ status: 200, body: { paid: null } });
    });
  });

  it('answers 400 for a chart it does not have', async () => {
    const { res, out } = fakeRes();
    await createApi({ env, version: 't', allowedHosts: () => HOSTS })(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', '/api/trending?chart=nope'), res);
    expect(out.status).toBe(400);
  });

  it('passes fetched text on, never as HTML', async () => {
    const fetchText = vi.fn().mockResolvedValue({ status: 200, contentType: 'text/html', body: '<script>x</script>', finalUrl: 'https://example.com/' });
    const api = createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText });
    const { res, out } = fakeRes();
    await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', '/api/fetch?url=https%3A%2F%2Fexample.com%2F'), res);
    expect(out.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('leaves other paths to the file server', async () => {
    const api = createApi({ env, version: '1', allowedHosts: () => HOSTS });
    expect(await api(req({ host: '127.0.0.1:5177' }, 'GET', '/index.html'), fakeRes().res)).toBe(false);
  });
});

describe('discovery routes: the page says which source, the key stays here', () => {
  const ask = async (api: ReturnType<typeof createApi>, path: string) => {
    const { res, out } = fakeRes();
    await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', path), res);
    return out;
  };
  const directory = () => vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.includes('podcastindex') ? { feeds: [{ url: 'https://example.com/pi', title: 'PI' }] } : { results: [{ feedUrl: 'https://example.com/apple', collectionName: 'Apple' }] })));
  const withKey = { ...env, podcastIndexKey: 'KEY12345', podcastIndexSecret: 'SECRET12345' };

  it('the service, started as `npm start` does, contacts nothing by itself (no warm-up)', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    const { serve } = await import('../server/main.ts');
    const server = await serve({ ...withKey, port: 0, dataDir: mkdtempSync(join(tmpdir(), 'sofa-start-')) }, 't', '/nonexistent');
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => server.close(r));
      vi.unstubAllGlobals();
    }
  });

  it('without a key: no Lightning shows, and no Podcast Index search (never Apple instead); nothing asked', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = createApi({ env, version: 't', allowedHosts: () => HOSTS });
      const none = await ask(api, '/api/lightning');
      expect(none.status).toBe(404);
      expect(JSON.parse(none.body).error).toMatch(/Podcast Index key/);
      const pi = await ask(api, '/api/search?q=x&source=podcastindex');
      expect(pi.status).toBe(404);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('a search must say which source: none, or anything else, is refused and nothing is asked', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = createApi({ env: withKey, version: 't', allowedHosts: () => HOSTS });
      for (const path of ['/api/search?q=x', '/api/search?q=x&source=', '/api/search?q=x&source=apple', '/api/search?q=x&source=PODCASTINDEX']) {
        expect((await ask(api, path)).status).toBe(400);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('signed Podcast Index requests never follow a redirect (the key would go with it); Apple’s may', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = createApi({ env: withKey, version: 't', allowedHosts: () => HOSTS });
      await ask(api, '/api/search?q=x&source=podcastindex');
      await ask(api, '/api/search?q=x&source=itunes');
      const signed = fetch.mock.calls.filter(([url]) => String(url).includes('podcastindex'));
      expect(signed.length).toBeGreaterThan(0);
      for (const [, init] of signed) expect(init).toMatchObject({ redirect: 'error' });
      const apple = fetch.mock.calls.filter(([url]) => String(url).startsWith('https://itunes.apple.com/'));
      for (const [, init] of apple) expect(init).toMatchObject({ redirect: 'follow' });
    } finally { vi.unstubAllGlobals(); }
  });

  it('with a key: Search goes where the page asks; neither the key nor the secret is ever sent to the page', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = createApi({ env: withKey, version: 't', allowedHosts: () => HOSTS });
      const apple = await ask(api, '/api/search?q=x&source=itunes');
      expect(JSON.parse(apple.body).results[0].source).toBe('itunes');
      const pi = await ask(api, '/api/search?q=x&source=podcastindex');
      expect(JSON.parse(pi.body).results[0].source).toBe('podcastindex');
      const config = await ask(api, '/api/config');
      for (const out of [apple, pi, config]) { expect(out.body).not.toContain('KEY12345'); expect(out.body).not.toContain('SECRET12345'); }
      expect(JSON.parse(config.body).discovery).toBe('podcastindex');
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('the switches: kept by the server, asked at every send', () => {
  const ask = async (api: ReturnType<typeof createApi>, path: string, method = 'GET', body?: unknown) => {
    const { res, out } = fakeRes();
    const r = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      headers: { host: '127.0.0.1:5177', 'x-sofa-podcasts': '1', ...(method === 'GET' ? {} : { origin: 'http://127.0.0.1:5177' }) }, method, url: path,
    }) as unknown as IncomingMessage;
    await api(r, res);
    return out;
  };
  const withKey = { ...env, podcastIndexKey: 'KEY12345', podcastIndexSecret: 'SECRET12345' };
  const fresh = (dataDir = mkdtempSync(join(tmpdir(), 'sofa-src-'))) => createApi({ env: { ...withKey, dataDir }, version: 't', allowedHosts: () => HOSTS });
  const directory = () => vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.includes('podcastindex') ? { feeds: [] } : { results: [{ feedUrl: 'https://example.com/apple', collectionName: 'Apple' }] })));
  const appleUrls = (fetch: ReturnType<typeof vi.fn>) => fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('apple.com'));

  it('are saved in the data folder: a restart (or another tab) gets the same; junk is ignored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sofa-src-'));
    const api = fresh(dir);
    expect(JSON.parse((await ask(api, '/api/sources')).body)).toEqual({ apple: true, lightning: true });
    expect(JSON.parse((await ask(api, '/api/sources', 'PATCH', { apple: false, lightning: 'no', other: 1 })).body)).toEqual({ apple: false, lightning: true });
    expect(JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8'))).toEqual({ apple: false, lightning: true });
    const again = fresh(dir);
    expect(JSON.parse((await ask(again, '/api/config')).body).sources).toEqual({ apple: false, lightning: true });
    expect((await ask(again, '/api/sources', 'PATCH', 'x')).status).toBe(400);
    // A change needs the page's origin, like any other that does something.
    const { res, out } = fakeRes();
    await again(Object.assign(Readable.from([Buffer.from('{"apple":true}')]), { headers: { host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, method: 'PATCH', url: '/api/sources' }) as unknown as IncomingMessage, res);
    expect(out.status).toBe(403);
  });

  it('a saved file that is there but can’t be read or understood fails closed: both off, said in the config, until a change is saved', async () => {
    const damaged: [string, (dir: string) => void][] = [
      ['not JSON', (dir) => writeFileSync(join(dir, 'sources.json'), '{"apple": fal')],
      ['not a set of switches', (dir) => writeFileSync(join(dir, 'sources.json'), '[false]')],
      ['a switch of the wrong type', (dir) => writeFileSync(join(dir, 'sources.json'), '{"apple":"false","lightning":false}')],
      ['a switch missing', (dir) => writeFileSync(join(dir, 'sources.json'), '{"apple":false}')],
      ['can’t be read', (dir) => mkdirSync(join(dir, 'sources.json'))], // EISDIR: not "none saved yet"
    ];
    for (const [label, damage] of damaged) {
      const dir = mkdtempSync(join(tmpdir(), 'sofa-src-'));
      damage(dir);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const fetch = directory();
      vi.stubGlobal('fetch', fetch);
      try {
        const api = fresh(dir);
        const config = JSON.parse((await ask(api, '/api/config')).body);
        expect([label, config.sources, config.sourcesUnreadable]).toEqual([label, { apple: false, lightning: false }, true]);
        for (const path of ['/api/search?q=x&source=itunes', '/api/trending', '/api/lightning']) expect((await ask(api, path)).status).toBe(403);
        expect(fetch).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalled(); // logged
        if (label === 'can’t be read') continue;
        // The owner changes one: saved over the damaged file; the other stays off.
        expect(JSON.parse((await ask(api, '/api/sources', 'PATCH', { apple: true })).body)).toEqual({ apple: true, lightning: false });
        expect(JSON.parse((await ask(api, '/api/config')).body).sourcesUnreadable).toBeUndefined();
        expect(JSON.parse((await ask(fresh(dir), '/api/config')).body)).toMatchObject({ sources: { apple: true, lightning: false } });
      } finally { vi.unstubAllGlobals(); warn.mockRestore(); }
    }
    // No file at all yet: both on, nothing said.
    const none = JSON.parse((await ask(fresh(), '/api/config')).body);
    expect([none.sources, none.sourcesUnreadable]).toEqual([{ apple: true, lightning: true }, undefined]);
  });

  it('a change names one switch and is merged: another tab’s choice of the other is kept', async () => {
    const api = fresh();
    await ask(api, '/api/sources', 'PATCH', { apple: false }); // tab A
    expect(JSON.parse((await ask(api, '/api/sources', 'PATCH', { lightning: false })).body)).toEqual({ apple: false, lightning: false }); // tab B, stale
    expect(JSON.parse((await ask(api, '/api/sources')).body)).toEqual({ apple: false, lightning: false });
    // The old way of sending both is refused.
    expect((await ask(api, '/api/sources', 'PUT', { apple: true, lightning: true })).status).toBe(405);
  });

  it('a save that fails is a 500 and changes nothing: the switch stays as it was, in force and on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sofa-src-'));
    const api = fresh(dir);
    await ask(api, '/api/sources', 'PATCH', { apple: false });
    // The folder can't be written now (here: the new copy's place taken by a folder). The saved file stays.
    mkdirSync(join(dir, 'sources.json.tmp'));
    const out = await ask(api, '/api/sources', 'PATCH', { apple: true });
    expect(out.status).toBe(500);
    expect(JSON.parse(out.body)).toMatchObject({ error: 'Couldn’t save that setting', apple: false });
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      expect((await ask(api, '/api/search?q=x&source=itunes')).status).toBe(403);
      // Opened again (a restart): the saved switch is still off.
      const reopened = fresh(dir);
      expect(JSON.parse((await ask(reopened, '/api/sources')).body)).toEqual({ apple: false, lightning: true });
      expect((await ask(reopened, '/api/search?q=x&source=itunes')).status).toBe(403);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('opening a card whose Apple lookup fails is a 502 “Couldn’t reach Apple just now”, never a 404 “no public feed”', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('timed out'); }));
    try {
      const out = await ask(fresh(), '/api/feed-url?id=123');
      expect(out.status).toBe(502);
      expect(JSON.parse(out.body).error).toBe('Couldn’t reach Apple just now. Try again.');
    } finally { vi.unstubAllGlobals(); }
  });

  it('a source switched off is refused (403), whatever a tab asks, and nothing is sent', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = fresh();
      await ask(api, '/api/sources', 'PATCH', { apple: false, lightning: false });
      for (const path of ['/api/search?q=x&source=itunes', '/api/search?q=x&source=podcastindex', '/api/trending', '/api/trending?chart=news', '/api/lightning', '/api/feed-url?id=123']) {
        const out = await ask(api, path);
        expect([path, out.status]).toEqual([path, 403]);
        expect(JSON.parse(out.body).error).toMatch(/switched off/);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('the replay: Trending held open, Apple switched off, then released: what was under way is aborted, and no Apple request follows', async () => {
    let release: (r: Response) => void = () => undefined;
    const fetch = vi.fn((url: string, _init?: RequestInit) => {
      if (url.includes('/rss/toppodcasts')) return new Promise<Response>((ok) => { release = ok; }); // ignores its signal: the send-time check must hold alone
      return Promise.resolve(new Response(JSON.stringify({ results: [] })));
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const api = fresh();
      const trending = ask(api, '/api/trending');
      await new Promise((r) => setTimeout(r, 10));
      expect(appleUrls(fetch)).toHaveLength(1);
      const signal = fetch.mock.calls[0]![1]!.signal!;
      expect(signal.aborted).toBe(false);
      await ask(api, '/api/sources', 'PATCH', { apple: false });
      expect(signal.aborted).toBe(true); // what was under way is stopped
      // Released anyway: shows without feed addresses, whose lookup would follow.
      release(new Response(JSON.stringify({ feed: { entry: [{ id: { attributes: { 'im:id': '1' } }, 'im:name': { label: 'One' } }] } })));
      await trending;
      await new Promise((r) => setTimeout(r, 20));
      expect(appleUrls(fetch)).toHaveLength(1); // no lookup, no marketing feed, nothing more
    } finally { vi.unstubAllGlobals(); }
  });

  it('switched on again: asked again', async () => {
    const fetch = directory();
    vi.stubGlobal('fetch', fetch);
    try {
      const api = fresh();
      await ask(api, '/api/sources', 'PATCH', { apple: false });
      await ask(api, '/api/sources', 'PATCH', { apple: true });
      expect((await ask(api, '/api/search?q=x&source=itunes')).status).toBe(200);
      expect(appleUrls(fetch)).toHaveLength(1);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('discovery', () => {
  it('signs Podcast Index requests', () => {
    const h = podcastIndexHeaders('KEY', 'SECRET', 1700000000);
    expect(h['X-Auth-Date']).toBe('1700000000');
    expect(h.Authorization).toMatch(/^[0-9a-f]{40}$/);
    expect(JSON.stringify(h)).not.toContain('SECRET');
  });

  it('falls back to iTunes without a key', async () => {
    const getJson = vi.fn().mockResolvedValue({ results: [{ feedUrl: 'https://example.com/feed', collectionName: 'Show', artistName: 'Host', artworkUrl600: 'https://example.com/a.jpg' }, { collectionName: 'No feed' }] });
    const d = new Discovery({ country: 'gb' }, getJson);
    expect(d.mode).toBe('itunes');
    const results = await d.search('bitcoin', 'itunes');
    expect(results).toEqual([{ feedUrl: 'https://example.com/feed', title: 'Show', author: 'Host', image: 'https://example.com/a.jpg', source: 'itunes' }]);
    expect(getJson.mock.calls[0]![0]).toContain('itunes.apple.com/search');
  });

  it('uses Podcast Index with a key', async () => {
    const getJson = vi.fn().mockResolvedValue({ feeds: [{ url: 'https://example.com/f', title: 'T', author: 'A', artwork: 'https://example.com/i.png', podcastGuid: 'g' }, { url: 'javascript:alert(1)' }] });
    const d = new Discovery({ country: 'gb', key: 'K', secret: 'S' }, getJson);
    const results = await d.search('x', 'podcastindex');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ podcastGuid: 'g', source: 'podcastindex' });
    expect(getJson.mock.calls[0]![1]).toHaveProperty('X-Auth-Key', 'K');
  });

  it('normalisers ignore junk', () => {
    expect(fromPodcastIndex(null)).toEqual([]);
    expect(fromItunes({ results: 'x' })).toEqual([]);
  });
});

describe('.env and logging', () => {
  it('parses .env lines', () => {
    expect(parseDotEnv('# c\nA=1\nB="two words"\nbad line\nC=\n')).toEqual({ A: '1', B: 'two words', C: '' });
  });

  it('loads defaults safely', () => {
    const e = loadEnv('/nonexistent', { DAILY_BUDGET_SATS: '-50', PODCAST_COUNTRY: 'xx1', NOSTR_RELAYS: 'wss://a.example,http://bad.example' });
    expect(e.dailyBudgetSats).toBe(0);
    expect(e.country).toBe('gb');
    expect(e.nostrRelays).toEqual(['wss://a.example']);
  });

  it('never prints a wallet connection, a bunker string, a key or a registered secret', () => {
    registerSecret('my-api-secret-value');
    const line = redact('nwc nostr+walletconnect://abc?relay=wss://r&secret=0123 bunker://pk?secret=x nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqq ' + 'ab'.repeat(32) + ' my-api-secret-value ?key=zzz');
    expect(line).not.toMatch(/walletconnect:\/\/abc|bunker:\/\/pk|nsec1q|abab|my-api-secret-value|zzz/);
  });
});

describe('a feed past the size limit', () => {
  const ask = async (api: ReturnType<typeof createApi>, path: string) => {
    const { res, out } = fakeRes();
    await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', path), res);
    return out;
  };
  // A 21 MB archive, streamed (no Content-Length): refused at the 20 MiB limit as it comes.
  const request: PinnedRequest = async () => ({ status: 200, headers: { 'content-type': 'application/rss+xml' }, body: Readable.from((function* () { for (let i = 0; i < 21; i++) yield Buffer.alloc(1_000_000, 0x20); })()) });
  const fetchText: typeof safeFetchText = (u, o) => safeFetchText(u, { ...o, resolve: async () => ['93.184.216.34'], request });

  it('the app’s feed reads (/api/fetch): 413, told apart from a bad address (the app marks its comments unchecked)', async () => {
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText }), `/api/fetch?url=${encodeURIComponent('https://example.com/archive')}`);
    expect(out.status).toBe(413);
    expect(JSON.parse(out.body)).toEqual({ error: 'That is too large' });
  });

  it('the payment-details read: refused as before (400), its wording untouched', async () => {
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: { qrBoosts: true, wallet: false } }), `/api/payment-details?feed=${encodeURIComponent('https://example.com/archive')}`);
    expect(out.status).toBe(400);
    expect(JSON.parse(out.body)).toEqual({ error: 'That is too large' });
  });
});

describe('the payment-details feed (read for a boost only)', () => {
  const PAY = { qrBoosts: true, wallet: false };
  const FEED = '<rss version="2.0"><channel><title>Show</title></channel></rss>';
  const ask = async (api: ReturnType<typeof createApi>, path: string) => {
    const { res, out } = fakeRes();
    await api(req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', path), res);
    return out;
  };
  const feedPath = (u: string) => `/api/payment-details?feed=${encodeURIComponent(u)}`;

  it('is fetched https only, on every hop, and passed on as XML', async () => {
    const fetchText = vi.fn().mockResolvedValue({ status: 200, contentType: 'text/html', body: FEED, finalUrl: 'https://example.com/feed' });
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: PAY }), feedPath('https://example.com/feed'));
    expect(out.status).toBe(200);
    expect(out.body).toBe(FEED);
    expect(out.headers['content-type']).toMatch(/^application\/xml/);
    expect(out.headers['cache-control']).toBe('no-store');
    expect(fetchText.mock.calls[0]![1]).toMatchObject({ httpsOnly: true, utf8Only: true });
    // Where it was finally read from, for the page to check against where the show was opened from.
    expect(out.headers['x-final-url']).toBe('https://example.com/feed');
  });

  it('an https feed redirected to http: refused before the http request is made (the token in its path never sent)', async () => {
    const asked: string[] = [];
    const request: PinnedRequest = async ({ url }) => {
      asked.push(url.href);
      return { status: 302, headers: { location: 'http://cdn.example.com/feed?token=sub7f3k9q2token' }, body: Readable.from([]) };
    };
    const fetchText: typeof safeFetchText = (u, o) => safeFetchText(u, { ...o, resolve: async () => ['93.184.216.34'], request });
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: PAY }), feedPath('https://example.com/feed'));
    expect(out.status).toBe(400);
    expect(asked).toEqual(['https://example.com/feed']);
    expect(out.body).not.toContain('sub7f3k9q2token');
  });

  it('a feed that isn’t UTF-8 (C3 A9 under windows-1252): refused, nothing to pay from', async () => {
    const request: PinnedRequest = async () => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=windows-1252' }, body: Readable.from([Buffer.from([0x3c, 0x72, 0x73, 0x73, 0x3e, 0xc3, 0xa9, 0x3c, 0x2f, 0x72, 0x73, 0x73, 0x3e])]) });
    const fetchText: typeof safeFetchText = (u, o) => safeFetchText(u, { ...o, resolve: async () => ['93.184.216.34'], request });
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: PAY }), feedPath('https://example.com/feed'));
    expect(out.status).toBe(400);
    expect(out.body).not.toContain('<rss>');
  });

  it('an http feed: refused, nothing fetched', async () => {
    const fetchText = vi.fn();
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: PAY }), feedPath('http://example.com/feed'));
    expect(out.status).toBe(400);
    expect(fetchText).not.toHaveBeenCalled();
  });

  it('not there while both ways to pay are locked off', async () => {
    const fetchText = vi.fn();
    const out = await ask(createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText, features: { qrBoosts: false, wallet: false } }), feedPath('https://example.com/feed'));
    expect(out.status).toBe(404);
    expect(fetchText).not.toHaveBeenCalled();
  });

  it('a feed that fails to fetch is logged by kind only: never its address or host name (either feed route)', async () => {
    const TOKEN = 'sub7f3k9q2token';
    const failing = vi.fn().mockRejectedValue(Object.assign(new Error(`Hostname/IP does not match certificate's altnames: Host: ${TOKEN}.feeds.example.com. is not in the cert's altnames`), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const api = createApi({ env, version: '1', allowedHosts: () => HOSTS, fetchText: failing, features: PAY });
      const a = await ask(api, feedPath(`https://${TOKEN}.feeds.example.com/feed`));
      const b = await ask(api, `/api/fetch?url=${encodeURIComponent(`https://${TOKEN}.feeds.example.com/feed`)}`);
      expect([a.status, b.status]).toEqual([502, 502]);
      const logged = warn.mock.calls.flat().join('\n');
      expect(logged).toContain('certificate or TLS error');
      expect(logged).not.toContain(TOKEN);
      expect(a.body + b.body).not.toContain(TOKEN);
    } finally { warn.mockRestore(); }
  });
});
