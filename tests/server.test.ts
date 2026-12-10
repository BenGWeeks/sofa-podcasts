// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApi, isOwnRequest } from '../server/api.ts';
import { Discovery, fromItunes, fromPodcastIndex, podcastIndexHeaders } from '../server/discovery.ts';
import { loadEnv, parseDotEnv, type Env } from '../server/env.ts';
import { redact, registerSecret } from '../server/log.ts';
import { Readable } from 'node:stream';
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

  it('has no payment endpoints while payments are locked off, and does not read the wallet settings', async () => {
    for (const [method, path] of [['GET', '/api/wallet'], ['POST', '/api/wallet/pairing'], ['POST', '/api/boost/prepare'], ['POST', '/api/qr/invoice'], ['GET', '/api/wallet/env']] as const) {
      const locked = fakeRes();
      await createApi({ env, version: 't', allowedHosts: () => HOSTS })(req({ host: '127.0.0.1:5177', origin: 'http://127.0.0.1:5177', 'x-sofa-podcasts': '1' }, method, path), locked.res);
      expect(locked.out.status, path).toBe(method === 'GET' ? 404 : 405);
    }
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '9000' })).toMatchObject({ walletPairingPort: undefined });
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '9000' }, true)).toMatchObject({ walletPairingPort: 9000 });
    expect(loadEnv('/nonexistent', { WALLET_PAIRING_PORT: '80' }, true)).toMatchObject({ walletPairingPort: undefined });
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
    const results = await d.search('bitcoin');
    expect(results).toEqual([{ feedUrl: 'https://example.com/feed', title: 'Show', author: 'Host', image: 'https://example.com/a.jpg', source: 'itunes' }]);
    expect(getJson.mock.calls[0]![0]).toContain('itunes.apple.com/search');
  });

  it('uses Podcast Index with a key', async () => {
    const getJson = vi.fn().mockResolvedValue({ feeds: [{ url: 'https://example.com/f', title: 'T', author: 'A', artwork: 'https://example.com/i.png', podcastGuid: 'g' }, { url: 'javascript:alert(1)' }] });
    const d = new Discovery({ country: 'gb', key: 'K', secret: 'S' }, getJson);
    const results = await d.search('x');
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
