/**
 * Fetch something from the public internet for the page (feeds, chapters, transcripts, OPML),
 * which it cannot fetch itself because most podcast hosts send no CORS headers. Guarded so a
 * feed cannot use it to reach this machine or the home network: http(s) only, no credentials
 * in the URL, every hostname resolved and refused if any address is not public (address.ts),
 * the connection made to those checked addresses and no others, redirects followed by hand and
 * checked the same way, a size limit and a timeout.
 */
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { pipeline, type Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip } from 'node:zlib';
import { isPublicAddress } from './address.ts';
import { decodeText, NotUtf8, strictUtf8 } from './charset.ts';

export class FetchRefused extends Error {}
/** Past the size limit (maxBytes): refused, and said so apart (a feed too big is not a bad address). */
export class TooLarge extends FetchRefused {}

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export interface CheckedUrl {
  url: URL;
  /** Every address the name had when it was checked: the only ones that may be connected to. */
  addresses: string[];
}

export async function checkUrl(raw: string, resolve: Resolver = defaultResolver): Promise<CheckedUrl> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FetchRefused('Not a valid address'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FetchRefused('Only http and https addresses');
  if (url.username || url.password) throw new FetchRefused('Addresses with a login are not fetched');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || /\.(localhost|local|lan|internal|home\.arpa)$/.test(host)) throw new FetchRefused('Local addresses are not fetched');
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => { throw new FetchRefused('That host could not be found'); });
  if (!addresses.length || !addresses.every(isPublicAddress)) throw new FetchRefused('Local addresses are not fetched');
  return { url, addresses };
}

export interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** The body, decompressed. */
  body: Readable;
  /** How many Content-Type header fields came (Node's `headers` keeps only the first). */
  contentTypeFields?: number;
  /** As many header fields came as Node collects: any after those (a second Content-Type, say) went unseen. */
  headersCapped?: boolean;
}

/** The most response header fields collected (Node's default, set here so it is known). */
export const MAX_HEADER_FIELDS = 2000;

export type PinnedRequest = (target: CheckedUrl, options: { headers: Record<string, string>; signal: AbortSignal }) => Promise<PinnedResponse>;

/**
 * GET a checked URL, connecting only to its checked addresses. The name is never looked up
 * again (it could answer differently: DNS rebinding); it is still what the server is asked for
 * and what its certificate must match.
 */
export const requestPinned: PinnedRequest = ({ url, addresses }, { headers, signal }) => new Promise((resolve, reject) => {
  const known = addresses.map((address) => ({ address, family: isIP(address) }));
  const pinned: LookupFunction = (_host, options, callback) => {
    const usable = options.family === 4 || options.family === 6 ? known.filter((a) => a.family === options.family) : known;
    const first = usable[0];
    if (!first) callback(Object.assign(new Error('No usable address'), { code: 'ENOTFOUND' }), '', 0);
    else if (options.all) callback(null, usable);
    else callback(null, first.address, first.family);
  };
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  // agent: false, so no connection is ever reused from another request.
  const req = send(url, { agent: false, lookup: pinned, signal, headers: { ...headers, 'accept-encoding': 'gzip, br' } }, (res: IncomingMessage) => {
    if ((res.statusCode ?? 0) < 200) { res.destroy(); reject(new Error('That server did not send a page')); return; }
    const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
    const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : null;
    // A failure on the way (either stream) ends the body with that error, for whoever reads it.
    const body: Readable = decoder ? pipeline(res, decoder, () => undefined) : res;
    const contentTypeFields = res.rawHeaders.filter((_, i) => i % 2 === 0).filter((name) => name.toLowerCase() === 'content-type').length;
    resolve({ status: res.statusCode ?? 0, headers: res.headers, body, contentTypeFields, headersCapped: res.rawHeaders.length / 2 >= MAX_HEADER_FIELDS });
  });
  req.maxHeadersCount = MAX_HEADER_FIELDS;
  req.on('error', reject);
  // An answer that is no answer ("101 Switching Protocols", or just hanging up): never wait for more.
  req.on('upgrade', (_res, socket) => { socket.destroy(); reject(new Error('That server did not send a page')); });
  req.on('close', () => reject(new Error('That server hung up')));
  req.end();
});

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  resolve?: Resolver;
  request?: PinnedRequest;
  accept?: string;
  /** Every request https, redirects included (payment-related fetches): an http hop is refused before it is made. */
  httpsOnly?: boolean;
  /** Answered by that address itself: a redirect is refused, not followed (a NIP-05 key must come from its own host). */
  noRedirects?: boolean;
  /** UTF-8 only, decoded strictly (charset.ts strictUtf8): anything else is refused. */
  utf8Only?: boolean;
}

export interface FetchedText {
  status: number;
  contentType: string;
  body: string;
  finalUrl: string;
}

export const USER_AGENT = 'SofaPodcasts/0.1 (+local TV podcast app)';

/** `work`, or a rejection as soon as `signal` aborts (a DNS lookup cannot be cancelled). */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export async function safeFetchText(raw: string, options: SafeFetchOptions = {}): Promise<FetchedText> {
  const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
  const request = options.request ?? requestPinned;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  let current = raw;
  for (let hop = 0; hop <= 5; hop++) {
    // https only: the scheme is checked before the name is even looked up (DNS learns nothing).
    if (options.httpsOnly) {
      let scheme: string;
      try { scheme = new URL(current).protocol; } catch { throw new FetchRefused('A bad address'); }
      if (scheme !== 'https:') throw new FetchRefused('Only https addresses');
    }
    const target = await orAborted(checkUrl(current, options.resolve), signal);
    // Checked before each request is made, the first and every redirect.
    if (options.httpsOnly && target.url.protocol !== 'https:') throw new FetchRefused('Only https addresses');
    const res = await orAborted(request(target, { headers: { 'user-agent': USER_AGENT, accept: options.accept ?? '*/*' }, signal }), signal);
    try {
      if (res.status >= 300 && res.status < 400) {
        if (options.noRedirects) throw new FetchRefused('A redirect, which this request does not follow');
        const next = res.headers.location;
        if (!next) throw new FetchRefused('A redirect with nowhere to go');
        try { current = new URL(next, target.url).href; } catch { throw new FetchRefused('A redirect to a bad address'); }
        continue;
      }
      // A part of it, which was never asked for, must not pass for the whole.
      if (res.status === 206 || res.headers['content-range']) throw new FetchRefused('That server sent only a part');
      if (Number(res.headers['content-length'] ?? 0) > maxBytes) throw new TooLarge('That is too large');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += (chunk as Buffer).byteLength;
        if (size > maxBytes) throw new TooLarge('That is too large');
        chunks.push(chunk as Buffer);
      }
      // Cut off by the time limit, a stream can end as if it were complete: half a feed is no feed.
      signal.throwIfAborted();
      const contentType = res.headers['content-type'] ?? 'application/octet-stream';
      const bytes = Buffer.concat(chunks);
      let body: string;
      // Two Content-Type fields: which one is meant can't be known.
      if (options.utf8Only && (res.contentTypeFields ?? 0) > 1) throw new FetchRefused('The feed has two Content-Types');
      // So many header fields that the rest weren't collected: a second Content-Type could be among them.
      if (options.utf8Only && res.headersCapped) throw new FetchRefused('The feed sent too many headers');
      try { body = options.utf8Only ? strictUtf8(bytes, contentType) : decodeText(bytes, contentType); } catch (e) {
        throw e instanceof NotUtf8 ? new FetchRefused(e.message) : e;
      }
      return { status: res.status, contentType, body, finalUrl: target.url.href };
    } finally {
      res.body.destroy();
    }
  }
  throw new FetchRefused('Too many redirects');
}
