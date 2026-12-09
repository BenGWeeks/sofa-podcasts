/**
 * Fetch something from the public internet for the page (feeds, chapters, transcripts, OPML,
 * Lightning address lookups), which it cannot fetch itself because most podcast hosts send no
 * CORS headers. Guarded so a feed cannot use it to reach this machine or the home network:
 * http(s) only, no credentials in the URL, every hostname resolved and refused if any address
 * is loopback, private, link-local or otherwise not public, redirects followed by hand and
 * re-checked, a size limit and a timeout.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class FetchRefused extends Error {}

export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (v === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (lower === '::' || lower === '::1') return false;
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff')) return false;
    return true;
  }
  return false;
}

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export async function checkUrl(raw: string, resolve: Resolver = defaultResolver): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FetchRefused('Not a valid address'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FetchRefused('Only http and https addresses');
  if (url.username || url.password) throw new FetchRefused('Addresses with a login are not fetched');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || host.endsWith('.home.arpa')) throw new FetchRefused('Local addresses are not fetched');
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => { throw new FetchRefused('That host could not be found'); });
  if (!addresses.length || !addresses.every(isPublicAddress)) throw new FetchRefused('Local addresses are not fetched');
  return url;
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
  accept?: string;
}

export interface FetchedText {
  status: number;
  contentType: string;
  body: string;
  finalUrl: string;
}

export const USER_AGENT = 'SofaPodcasts/0.1 (+local TV podcast app)';

export async function safeFetchText(raw: string, options: SafeFetchOptions = {}): Promise<FetchedText> {
  const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  let current = raw;
  for (let hop = 0; hop <= 5; hop++) {
    const url = await checkUrl(current, options.resolve);
    const res = await fetchImpl(url.href, { redirect: 'manual', signal, headers: { 'user-agent': USER_AGENT, accept: options.accept ?? '*/*' } });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      if (!next) throw new FetchRefused('A redirect with nowhere to go');
      current = new URL(next, url).href;
      continue;
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) throw new FetchRefused('That is too large');
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel(); throw new FetchRefused('That is too large'); }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
    return { status: res.status, contentType: res.headers.get('content-type') ?? 'application/octet-stream', body: new TextDecoder('utf-8').decode(bytes), finalUrl: url.href };
  }
  throw new FetchRefused('Too many redirects');
}
