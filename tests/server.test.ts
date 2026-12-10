// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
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

const env: Env = { port: 5177, country: 'gb', nwcMock: false, dailyBudgetSats: 1000, nostrRelays: ['wss://relay.example.com'], dataDir: '/nonexistent', nwcUrl: 'nostr+walletconnect://abc?secret=def' };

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

  it('builds trending from the chart plus one lookup', async () => {
    const getJson = vi.fn()
      .mockResolvedValueOnce({ feed: { results: [{ id: '123' }, { id: 'bad id' }, { id: '456' }] } })
      .mockResolvedValueOnce({ results: [] });
    await new Discovery({ country: 'gb' }, getJson).trending();
    expect(getJson.mock.calls[1]![0]).toContain('lookup?id=123,456');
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
