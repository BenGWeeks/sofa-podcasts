// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createApi, isOwnRequest } from '../server/api.ts';
import { Discovery, fromItunes, fromPodcastIndex, podcastIndexHeaders } from '../server/discovery.ts';
import { loadEnv, parseDotEnv, type Env } from '../server/env.ts';
import { redact, registerSecret } from '../server/log.ts';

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

const env: Env = { port: 5177, country: 'gb', nwcMock: false, dailyBudgetSats: 1000, nostrRelays: ['wss://relay.example.com'], dataDir: '/nonexistent', sofaSocket: null, nwcUrl: 'nostr+walletconnect://abc?secret=def' };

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
    await api(req({ host: '127.0.0.1:5177', origin: 'https://evil.example', 'x-sofa-podcasts': '1' }, 'GET', '/api/wallet/env'), a.res);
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
    expect(JSON.parse(out.body)).toMatchObject({ discovery: 'podcastindex', envWallet: false, mockWallet: false, defaultDailyBudgetSats: 1000 });
    expect(out.body).not.toContain('SECRET12345');
    expect(out.body).not.toContain('walletconnect');
  });

  it('has no wallet endpoint while payments are locked off', async () => {
    const own = req({ host: '127.0.0.1:5177', 'x-sofa-podcasts': '1' }, 'GET', '/api/wallet/env');
    const locked = fakeRes();
    await createApi({ env, version: 't', allowedHosts: () => HOSTS })(own, locked.res);
    expect(locked.out.status).toBe(404);
    expect(locked.out.body).not.toContain('walletconnect');
    const unlocked = fakeRes();
    await createApi({ env, version: 't', allowedHosts: () => HOSTS, payments: true })(own, unlocked.res);
    expect(unlocked.out.status).toBe(200);
  });

  it('does not even read the wallet secret while payments are locked off', () => {
    const vars = { NWC_URL: 'nostr+walletconnect://abc?secret=def', NWC_MOCK: 'true' };
    expect(loadEnv('/nonexistent', vars)).toMatchObject({ nwcUrl: undefined, nwcMock: false });
    expect(loadEnv('/nonexistent', vars, true)).toMatchObject({ nwcUrl: vars.NWC_URL, nwcMock: true });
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
