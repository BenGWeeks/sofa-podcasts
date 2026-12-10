/**
 * The local server's API, used by both `npm start` (server/main.ts) and the Vite dev server.
 *
 * Who may call it: only this app's own page. The server listens on 127.0.0.1 only; every
 * /api request must name this server in its Host header (no DNS rebinding), come from its
 * own origin when the browser says where it came from, and carry the x-sofa-podcasts header
 * (which a page on another site cannot add without a CORS preflight that is never answered).
 * Only GET is accepted, and nothing it does changes anything but this app's own saved charts.
 * The one exception is POST /api/dictate, which asks Sofa to listen (server/dictate.ts).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CHARTS, CLIENT_HEADER, type ServerConfig } from '../shared/api.ts';
import { PAYMENTS } from '../shared/features.ts';
import { FileChartStore } from './charts.ts';
import { dictate, dictationAvailable, dictationFailure, DICTATE_TIMEOUT_MS } from './dictate.ts';
import { Discovery } from './discovery.ts';
import type { Env } from './env.ts';
import { log } from './log.ts';
import { FetchRefused, safeFetchText } from './safe-fetch.ts';

export interface ApiDeps {
  env: Env;
  version: string;
  /** host:port values this server answers to. */
  allowedHosts: () => string[];
  fetchText?: typeof safeFetchText;
  /** Tests only: shared/features.ts decides. */
  payments?: boolean;
  dictateTimeoutMs?: number;
}

function send(res: ServerResponse, status: number, body: unknown, contentType = 'application/json; charset=utf-8'): void {
  res.statusCode = status;
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** Is this request from our own page? */
export function isOwnRequest(req: Pick<IncomingMessage, 'headers' | 'method'>, allowedHosts: string[]): boolean {
  const host = req.headers.host ?? '';
  if (!allowedHosts.includes(host)) return false;
  const origin = req.headers.origin;
  if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) return false;
  return req.headers[CLIENT_HEADER] === '1';
}

const OPML_NAME = /^[A-Za-z0-9 _.-]{1,100}\.(opml|xml)$/;

export function createApi(deps: ApiDeps) {
  const payments = deps.payments ?? PAYMENTS;
  const fetchText = deps.fetchText ?? safeFetchText;
  const getJson = async (url: string, headers?: Record<string, string>, timeoutMs = 15_000) => {
    const res = await fetch(url, { headers: headers ?? {}, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Directory answered ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  const discovery = new Discovery({ key: deps.env.podcastIndexKey, secret: deps.env.podcastIndexSecret, country: deps.env.country }, getJson, undefined,
    new FileChartStore(join(deps.env.dataDir, 'charts.json'), (e) => log.warn('charts not saved:', e)));
  let listening = false;
  const importDir = join(deps.env.dataDir, 'import');

  /** Handle /api/*. Returns false for any other path (the caller serves files). */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!url.pathname.startsWith('/api/')) return false;
    const method = url.pathname === '/api/dictate' ? 'POST' : 'GET';
    if (req.method !== method) { send(res, 405, { error: `${method} only` }); return true; }
    if (!isOwnRequest(req, deps.allowedHosts())) { send(res, 403, { error: 'Not allowed' }); return true; }
    try {
      switch (url.pathname) {
        case '/api/config': {
          const config: ServerConfig = {
            discovery: discovery.mode,
            nostrRelays: deps.env.nostrRelays,
            envWallet: payments && Boolean(deps.env.nwcUrl),
            mockWallet: payments && deps.env.nwcMock,
            defaultDailyBudgetSats: deps.env.dailyBudgetSats,
            dictation: dictationAvailable(deps.env.sofaSocket),
            version: deps.version,
          };
          send(res, 200, config);
          return true;
        }
        case '/api/search':
          send(res, 200, { results: await discovery.search(url.searchParams.get('q') ?? '') });
          return true;
        case '/api/trending': {
          const wanted = url.searchParams.get('chart') ?? 'top';
          const chart = CHARTS.find((c) => c.id === wanted);
          if (!chart) { send(res, 400, { error: 'Unknown chart' }); return true; }
          send(res, 200, { results: await discovery.chart(chart.id) });
          return true;
        }
        case '/api/feed-url': {
          // A chart entry whose feed address wasn't known when the chart was sent.
          const feedUrl = await discovery.feedFor(url.searchParams.get('id') ?? '');
          if (feedUrl) send(res, 200, { feedUrl }); else send(res, 404, { error: 'That show has no public feed' });
          return true;
        }
        case '/api/dictate': {
          // Nothing in the request is used: its body, query and headers never reach Sofa.
          const socket = deps.env.sofaSocket;
          if (!dictationAvailable(socket)) { send(res, 200, dictationFailure('unavailable')); return true; }
          if (listening) { send(res, 200, dictationFailure('busy')); return true; }
          listening = true;
          // The page gave up (Back, or closed): hang up on Sofa, so it stops listening.
          const gone = new AbortController();
          const onClose = () => gone.abort();
          res.once('close', onClose);
          try {
            const reply = await dictate(socket, gone.signal, deps.dictateTimeoutMs ?? DICTATE_TIMEOUT_MS);
            if (!gone.signal.aborted) send(res, 200, reply);
          } finally {
            listening = false;
            res.off('close', onClose);
          }
          return true;
        }
        case '/api/fetch': {
          const target = url.searchParams.get('url') ?? '';
          const got = await fetchText(target);
          // Pass the text on, never as HTML that could run in our origin.
          const type = /json/i.test(got.contentType) ? 'application/json; charset=utf-8' : /xml|rss|atom|opml/i.test(got.contentType) ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8';
          res.setHeader('x-final-url', encodeURI(got.finalUrl));
          send(res, got.status >= 200 && got.status < 300 ? 200 : 502, got.body, type);
          return true;
        }
        case '/api/opml/local': {
          const name = url.searchParams.get('name');
          if (!name) {
            let files: string[] = [];
            try { files = readdirSync(importDir).filter((f) => OPML_NAME.test(f) && statSync(join(importDir, f)).isFile()); } catch { /* no folder yet */ }
            send(res, 200, { folder: importDir, files });
            return true;
          }
          if (!OPML_NAME.test(name)) { send(res, 400, { error: 'Bad file name' }); return true; }
          send(res, 200, readFileSync(join(importDir, name), 'utf8'), 'application/xml; charset=utf-8');
          return true;
        }
        default:
          if (payments && url.pathname === '/api/wallet/env') {
            // The .env wallet connection, for this app's own page only (checked above). Never logged.
            send(res, 200, { url: deps.env.nwcUrl ?? null });
            return true;
          }
          send(res, 404, { error: 'Unknown' });
          return true;
      }
    } catch (e) {
      const refused = e instanceof FetchRefused;
      if (!refused) log.warn(`${url.pathname} failed:`, e);
      send(res, refused ? 400 : 502, { error: refused ? (e as Error).message : 'Could not fetch that' });
      return true;
    }
  }
  return Object.assign(handle, { warm: () => discovery.warm() });
}
