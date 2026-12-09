// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApi, isOwnRequest } from '../server/api.ts';
import { Discovery, fromItunes, fromPodcastIndex, podcastIndexHeaders } from '../server/discovery.ts';
import { loadEnv, parseDotEnv, type Env } from '../server/env.ts';
import { redact, registerSecret } from '../server/log.ts';
import { checkUrl, isPublicAddress, safeFetchText } from '../server/safe-fetch.ts';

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
    expect(JSON.parse(out.body)).toMatchObject({ discovery: 'podcastindex', envWallet: true, defaultDailyBudgetSats: 1000 });
    expect(out.body).not.toContain('SECRET12345');
    expect(out.body).not.toContain('walletconnect');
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

describe('fetching for the page cannot reach the local network', () => {
  it('knows public from private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.10', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1']) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('refuses local hosts, odd schemes, logins, and names that resolve privately', async () => {
    const resolve = async (host: string) => (host === 'sneaky.example.com' ? ['192.168.1.1'] : ['93.184.216.34']);
    await expect(checkUrl('http://localhost/x', resolve)).rejects.toThrow();
    await expect(checkUrl('http://printer.local/x', resolve)).rejects.toThrow();
    await expect(checkUrl('file:///etc/passwd', resolve)).rejects.toThrow();
    await expect(checkUrl('https://user:pw@example.com/', resolve)).rejects.toThrow();
    await expect(checkUrl('https://sneaky.example.com/feed', resolve)).rejects.toThrow();
    await expect(checkUrl('http://10.0.0.1/', resolve)).rejects.toThrow();
    await expect(checkUrl('https://example.com/feed', resolve)).resolves.toBeInstanceOf(URL);
  });

  it('re-checks every redirect', async () => {
    const resolve = async () => ['93.184.216.34'];
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }));
    await expect(safeFetchText('https://example.com/feed', { resolve, fetchImpl })).rejects.toThrow(/Local/);
  });

  it('stops at the size limit', async () => {
    const resolve = async () => ['93.184.216.34'];
    const fetchImpl = vi.fn().mockResolvedValue(new Response('x'.repeat(5000)));
    await expect(safeFetchText('https://example.com/feed', { resolve, fetchImpl, maxBytes: 1000 })).rejects.toThrow(/too large/);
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
