// @vitest-environment node
// /api/episode-by-guid when the page gives up: Podcast Index (faked; nothing leaves the machine)
// is asked no more. The page here is a real local request, aborted.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApi } from '../server/api.ts';
import { loadEnv } from '../server/env.ts';

const SHOW = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
const realFetch = globalThis.fetch;
let dir: string, http: HttpServer | undefined, base: string;
let upstream: { url: string; signal: AbortSignal }[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sofa-guid-'));
  upstream = [];
  // Podcast Index: never answers, only notes what it was asked and whether that was called off.
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://api.podcastindex.org/')) return realFetch(input, init);
    upstream.push({ url, signal: init!.signal! });
    return new Promise((_r, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
  });
  const env = loadEnv('/nonexistent', { SOFA_PODCASTS_DATA: dir, PODCASTINDEX_API_KEY: 'k', PODCASTINDEX_API_SECRET: 's' });
  let host = '';
  const api = createApi({ env, version: 't', allowedHosts: () => [host] });
  http = createHttp((req, res) => void api(req, res));
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
  base = `http://${host}`;
});
afterEach(() => {
  vi.unstubAllGlobals();
  http?.closeAllConnections();
  http?.close();
  rmSync(dir, { recursive: true, force: true });
});

it('the page gives up during the show lookup: it is called off, and the episode is never asked for', async () => {
  const page = new AbortController();
  const asking = realFetch(`${base}/api/episode-by-guid?guid=${SHOW}&item=ep-1`, { headers: { 'x-sofa-podcasts': '1' }, signal: page.signal }).catch(() => 'gone');
  for (let i = 0; i < 200 && !upstream.length; i++) await new Promise((r) => setTimeout(r, 5));
  expect(upstream.map((u) => new URL(u.url).pathname)).toEqual(['/api/1.0/podcasts/byguid']);
  page.abort();
  expect(await asking).toBe('gone');
  for (let i = 0; i < 200 && !upstream[0]!.signal.aborted; i++) await new Promise((r) => setTimeout(r, 5));
  expect(upstream[0]!.signal.aborted).toBe(true);
  await new Promise((r) => setTimeout(r, 50));
  expect(upstream).toHaveLength(1);
});
