/**
 * The local server's API, used by both `npm start` (server/main.ts) and the Vite dev server.
 *
 * Who may call it: only this app's own page. The server listens on 127.0.0.1 only; every
 * /api request must name this server in its Host header (no DNS rebinding), come from its
 * own origin when the browser says where it came from, and carry the x-sofa-podcasts header
 * (which a page on another site cannot add without a CORS preflight that is never answered).
 * Only GET is accepted, and nothing it does changes anything but this app's own saved charts.
 * The exceptions: POST /api/dictate, which asks Sofa to listen (server/dictate.ts),
 * PATCH /api/sources, which saves a discovery switch (server/sources.ts), and, only when
 * payments are unlocked in the build, the payment paths (server/payments/routes.ts).
 * Anything but a GET must also name this app's own origin.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { CHARTS, CLIENT_HEADER, type ServerConfig } from '../shared/api.ts';
import { QR_BOOSTS, WALLET, ZAPS } from '../shared/features.ts';
import { FileChartStore } from './charts.ts';
import { dictate, dictationAvailable, dictationFailure, DICTATE_TIMEOUT_MS } from './dictate.ts';
import { Discovery, NoPodcastIndexKey } from './discovery.ts';
import type { Env } from './env.ts';
import { log } from './log.ts';
import { listOpmlFiles, OpmlFileError, readOpmlFile } from './opml-files.ts';
import { FetchRefused, safeFetchText, TooLarge } from './safe-fetch.ts';
import { LnurlError, type JsonFetch } from './payments/lnurl.ts';
import { paymentRoutes, type PaymentFeatures, type PaymentRoutesOptions } from './payments/routes.ts';
import { SourceOff, Switches, SwitchesNotSaved } from './sources.ts';

export interface ApiDeps {
  env: Env;
  version: string;
  /** host:port values this server answers to. */
  allowedHosts: () => string[];
  fetchText?: typeof safeFetchText;
  /** Tests only: shared/features.ts decides. */
  features?: PaymentFeatures;
  /** Tests only: fakes for the keyring, wallet, clock and LAN address. */
  paymentFakes?: Pick<PaymentRoutesOptions, 'keyring' | 'newWallet' | 'clock' | 'lanAddress' | 'pairingPort' | 'clockSynced'>;
  dictateTimeoutMs?: number;
}

function send(res: ServerResponse, status: number, body: unknown, contentType = 'application/json; charset=utf-8'): void {
  res.statusCode = status;
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** A small JSON body (the switches): at most `max` bytes. */
async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new Error('Too large');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

/** Is this request from our own page? */
export function isOwnRequest(req: Pick<IncomingMessage, 'headers' | 'method'>, allowedHosts: string[]): boolean {
  const host = req.headers.host ?? '';
  if (!allowedHosts.includes(host)) return false;
  // The page's own origin is exactly the address it asked: http:// and this very Host.
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  return req.headers[CLIENT_HEADER] === '1';
}

const FEED_PATHS = new Set(['/api/fetch', '/api/payment-details']);

/** What kind of failure a fetch had, in fixed words: nothing from the error's own text. */
export function fetchFailure(e: unknown): string {
  const code = String((e as { code?: unknown })?.code ?? (e as { cause?: { code?: unknown } })?.cause?.code ?? '');
  const name = String((e as { name?: unknown })?.name ?? '');
  if (name === 'AbortError' || name === 'TimeoutError' || /TIMEDOUT|TIMEOUT/.test(code)) return 'timed out';
  if (/^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)$/.test(code)) return 'name not found';
  if (/CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/.test(code)) return 'certificate or TLS error';
  if (/^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE)$/.test(code)) return 'connection failed';
  return 'fetch failed';
}

/** A response's body as text, refused (and the rest left unread) past `maxBytes`. */
export async function cappedText(res: Response, maxBytes: number): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) { await res.body?.cancel(); throw new Error('The directory’s answer is too long'); }
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); throw new Error('The directory’s answer is too long'); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export function createApi(deps: ApiDeps) {
  const features = deps.features ?? { qrBoosts: QR_BOOSTS, wallet: WALLET, zaps: ZAPS };
  const fetchText = deps.fetchText ?? safeFetchText;
  const getJson = async (url: string, headers?: Record<string, string>, timeoutMs = 15_000, stop?: AbortSignal, maxBytes?: number) => {
    // A signed request (Podcast Index's key in its headers) never follows a redirect: the key stays with it.
    const signal = stop ? AbortSignal.any([AbortSignal.timeout(timeoutMs), stop]) : AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, { headers: headers ?? {}, signal, redirect: headers ? 'error' : 'follow' });
    if (!res.ok) throw new Error(`Directory answered ${res.status}`);
    if (maxBytes === undefined) return res.json() as Promise<unknown>;
    return JSON.parse(await cappedText(res, maxBytes)) as unknown;
  };
  const switches = new Switches(join(deps.env.dataDir, 'sources.json'), Boolean(deps.env.podcastIndexKey && deps.env.podcastIndexSecret), (e) => log.warn('discovery switches: couldn’t read or save sources.json:', e));
  const discovery = new Discovery({ key: deps.env.podcastIndexKey, secret: deps.env.podcastIndexSecret, country: deps.env.country }, getJson, undefined,
    new FileChartStore(join(deps.env.dataDir, 'charts.json'), (e) => log.warn('charts not saved:', e)), switches);
  /** Refuse a source switched off, whichever tab asks. */
  const off = (res: ServerResponse, source: 'itunes' | 'podcastindex'): boolean => {
    if (switches.allowed(source)) return false;
    send(res, 403, { error: new SourceOff(source).message });
    return true;
  };
  let listening = false;
  const importDir = join(deps.env.dataDir, 'import');
  /** A Lightning address's JSON: https only, every request of the way (each redirect is checked before it is followed), never a private address. */
  const lnurlJson: JsonFetch = async (target, options) => {
    if (!target.startsWith('https://')) throw new LnurlError('The Lightning address is not https');
    let got;
    try { got = await fetchText(target, { maxBytes: 256 * 1024, timeoutMs: 15_000, accept: 'application/json', httpsOnly: true, ...(options?.noRedirects ? { noRedirects: true } : {}) }); } catch (e) {
      if (e instanceof FetchRefused && /https/.test(e.message)) throw new LnurlError('The Lightning address is not https');
      throw e;
    }
    if (!got.finalUrl.startsWith('https://')) throw new LnurlError('The Lightning address is not https');
    // Only a successful answer counts: an error page's JSON (a NIP-05 key, a pay request, an
    // invoice) is not taken as the answer.
    if (!(got.status >= 200 && got.status < 300)) throw new LnurlError('The Lightning address did not answer');
    try { return JSON.parse(got.body) as unknown; } catch { throw new LnurlError('The Lightning address did not answer'); }
  };
  // Not even made while both are locked off; without WALLET no wallet file is read, no keyring asked.
  const pay = features.qrBoosts || features.wallet ? paymentRoutes({ features, env: deps.env, version: deps.version, getJson: lnurlJson, ...deps.paymentFakes }) : null;

  /** Handle /api/*. Returns false for any other path (the caller serves files). */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!url.pathname.startsWith('/api/')) return false;
    const method = url.pathname === '/api/dictate' ? 'POST' : url.pathname === '/api/sources' && req.method === 'PATCH' ? 'PATCH' : 'GET';
    const methods = pay?.methods(url.pathname) || [method];
    if (!methods.includes(req.method ?? '')) { send(res, 405, { error: `${methods.join(' or ')} only` }); return true; }
    // A browser always names the page's origin on anything but a GET (Sofa listening, a switch, payments): it must be there.
    if (!isOwnRequest(req, deps.allowedHosts()) || (req.method !== 'GET' && !req.headers.origin)) { send(res, 403, { error: 'Not allowed' }); return true; }
    if (pay && await pay.route(req, res, url, send)) return true;
    try {
      switch (url.pathname) {
        case '/api/config': {
          const config: ServerConfig = {
            discovery: discovery.mode,
            sources: switches.get(),
            ...(switches.unreadable ? { sourcesUnreadable: true as const } : {}),
            nostrRelays: deps.env.nostrRelays,
            dictation: dictationAvailable(deps.env.sofaSocket),
            version: deps.version,
          };
          send(res, 200, config);
          return true;
        }
        case '/api/search': {
          // The page says which source its switches allow; Podcast Index still needs a key.
          // Exactly the source the page's switches allow: none is assumed.
          const source = url.searchParams.get('source');
          if (source !== 'podcastindex' && source !== 'itunes') { send(res, 400, { error: 'Which source to search?' }); return true; }
          if (source === 'podcastindex' && discovery.mode !== 'podcastindex') { send(res, 404, { error: new NoPodcastIndexKey().message }); return true; }
          if (off(res, source)) return true;
          send(res, 200, { results: await discovery.search(url.searchParams.get('q') ?? '', source) });
          return true;
        }
        case '/api/episode-by-guid': {
          // Home's rows from Nostr: a show's podcast:guid and an episode's guid, as the notes tag them.
          if (discovery.mode !== 'podcastindex') { send(res, 404, { error: new NoPodcastIndexKey().message }); return true; }
          if (off(res, 'podcastindex')) return true;
          // The page gave up (the refresh's deadline, or Home left): Podcast Index is asked no more.
          const gone = new AbortController();
          const onClose = () => { if (!res.writableFinished) gone.abort(new Error('The page has gone')); };
          res.once('close', onClose);
          try {
            const found = await discovery.episodeByGuid(url.searchParams.get('guid') ?? '', url.searchParams.get('item') ?? '', gone.signal);
            if (gone.signal.aborted) return true;
            if (found) send(res, 200, found); else send(res, 404, { error: 'Not in Podcast Index' });
          } catch (e) {
            if (gone.signal.aborted) return true;
            throw e;
          } finally {
            res.off('close', onClose);
          }
          return true;
        }
        case '/api/lightning':
          if (discovery.mode !== 'podcastindex') { send(res, 404, { error: new NoPodcastIndexKey().message }); return true; }
          if (off(res, 'podcastindex')) return true;
          send(res, 200, { results: await discovery.lightning() });
          return true;
        case '/api/trending': {
          const wanted = url.searchParams.get('chart') ?? 'top';
          const chart = CHARTS.find((c) => c.id === wanted);
          if (!chart) { send(res, 400, { error: 'Unknown chart' }); return true; }
          if (off(res, 'itunes')) return true;
          send(res, 200, { results: await discovery.chart(chart.id) });
          return true;
        }
        case '/api/feed-url': {
          // A chart entry whose feed address wasn't known when the chart was sent.
          if (off(res, 'itunes')) return true;
          let feedUrl: string;
          try { feedUrl = await discovery.feedFor(url.searchParams.get('id') ?? ''); } catch (e) {
            if (e instanceof SourceOff || (e as { cause?: unknown })?.cause instanceof SourceOff) throw e;
            log.warn('feed lookup failed:', e);
            send(res, 502, { error: 'Couldn’t reach Apple just now. Try again.' });
            return true;
          }
          if (feedUrl) send(res, 200, { feedUrl }); else send(res, 404, { error: 'That show has no public feed' });
          return true;
        }
        case '/api/sources': {
          if (method === 'PATCH') {
            // Only the switches named are changed: another tab's choice of the other is kept.
            const change = await readJson(req, 1024).catch(() => null);
            if (!change || typeof change !== 'object' || Array.isArray(change)) { send(res, 400, { error: 'Send the switch as JSON' }); return true; }
            try { send(res, 200, switches.set(change as Record<string, unknown>)); } catch (e) {
              if (!(e instanceof SwitchesNotSaved)) throw e;
              send(res, 500, { error: e.message, ...switches.get() });
            }
          } else send(res, 200, switches.get());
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
        case '/api/payment-details': {
          // The feed, for the boost dialog to read who to pay from: only while a way to pay is
          // unlocked, and https on every hop (an http one could be read or changed on the way).
          if (!pay) { send(res, 404, { error: 'Unknown' }); return true; }
          const target = url.searchParams.get('feed') ?? '';
          if (!target.startsWith('https://')) { send(res, 400, { error: 'The feed is not https' }); return true; }
          const got = await fetchText(target, { httpsOnly: true, utf8Only: true, accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.5' });
          if (!got.finalUrl.startsWith('https://')) { send(res, 400, { error: 'The feed is not https' }); return true; }
          // Where it was finally read from: the boost pays only if that is where the show was opened from.
          res.setHeader('x-final-url', encodeURI(got.finalUrl));
          send(res, got.status >= 200 && got.status < 300 ? 200 : 502, got.status >= 200 && got.status < 300 ? got.body : { error: 'Could not fetch that' }, 'application/xml; charset=utf-8');
          return true;
        }
        case '/api/opml/local': {
          const name = url.searchParams.get('name');
          if (!name) send(res, 200, { folder: importDir, files: listOpmlFiles(importDir) });
          else send(res, 200, readOpmlFile(importDir, name), 'application/xml; charset=utf-8');
          return true;
        }
        default:
          send(res, 404, { error: 'Unknown' });
          return true;
      }
    } catch (e) {
      if (e instanceof OpmlFileError) { send(res, e.status, { error: e.message }); return true; }
      if (e instanceof SourceOff || (e as { cause?: unknown })?.cause instanceof SourceOff) { send(res, 403, { error: (e instanceof SourceOff ? e : (e as { cause: SourceOff }).cause).message }); return true; }
      // A feed past the size limit: 413, so the app can tell it apart (its comments can't be checked).
      if (e instanceof TooLarge && url.pathname === '/api/fetch') { send(res, 413, { error: e.message }); return true; }
      const refused = e instanceof FetchRefused;
      // A feed's address (even its host name) can hold a subscriber's token, and a fetch error can
      // name it: for those, only what kind of failure it was.
      if (!refused) log.warn(`${url.pathname} failed:`, FEED_PATHS.has(url.pathname) ? fetchFailure(e) : e);
      send(res, refused ? 400 : 502, { error: refused ? (e as Error).message : 'Could not fetch that' });
      return true;
    }
  }
  return Object.assign(handle, { close: () => pay?.close() });
}
