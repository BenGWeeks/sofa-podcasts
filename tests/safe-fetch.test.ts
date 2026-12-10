// @vitest-environment node
// The fetch proxy must never reach this machine or the home network, whatever a feed says.
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressBytes, isPublicAddress } from '../server/address.ts';
import { checkUrl, MAX_HEADER_FIELDS, requestPinned, safeFetchText, type PinnedRequest } from '../server/safe-fetch.ts';

const PUBLIC = '93.184.216.34';
const toPublic = async () => [PUBLIC];
const answer = (status: number, headers: Record<string, string>, body = '') => async () => ({ status, headers, body: Readable.from(body ? [Buffer.from(body)] : []) });

describe('which addresses are public', () => {
  it.each([
    // IPv4: this machine, private, carrier NAT, link-local, documentation, benchmarks, multicast, reserved
    '0.0.0.0', '0.1.2.3', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.9.9.9', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.10', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.7', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    // IPv6: unspecified, loopback, unique local, link-local (with a zone too), site-local, multicast, discard, documentation
    '::', '::1', '0:0:0:0:0:0:0:1', 'fc00::1', 'fd00::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', 'feff::1', 'ff02::1', '100::1', '2001:db8::1', '3fff::1',
    // IPv4 inside IPv6: mapped (dotted, hex, long), compatible, NAT64, 6to4, Teredo
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:7F00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:192.168.1.1', '::ffff:c0a8:101', '::ffff:a00:1',
    '::127.0.0.1', '::7f00:1', '64:ff9b::a00:1', '64:ff9b::10.0.0.1', '64:ff9b::808:808', '64:ff9b:1::a00:1', '2002:7f00:1::', '2002:c0a8:101::1', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    // not addresses
    '', 'example.com', '1.2.3', '::g',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(['1.1.1.1', PUBLIC, '100.63.0.1', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.0.78.12', '198.17.0.1', '223.255.255.1', '2606:4700::1111', '2a00:1450:4009::200e', '2001:200::1', '2001:4860:4860::8888', '::ffff:1.1.1.1', '::ffff:101:101'])('allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true));

  it('reads every spelling as the same bytes', () => {
    expect(addressBytes('::ffff:127.0.0.1')).toEqual(addressBytes('0:0:0:0:0:ffff:7f00:1'));
    expect(addressBytes('1:2::3')).toEqual([0, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3]);
    expect(addressBytes('nonsense')).toBeNull();
  });
});

describe('checking a URL', () => {
  it.each([
    'http://localhost/x', 'http://localhost./x', 'http://a.localhost/x', 'http://printer.local/x', 'http://printer.local./x', 'http://nas.lan/', 'http://x.internal/', 'http://x.home.arpa/',
    'file:///etc/passwd', 'ftp://example.com/', 'https://user:pw@example.com/', 'not a url',
    'http://10.0.0.1/', 'http://127.1/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://0/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]:5198/local.txt', 'http://[::ffff:7f00:1]:5198/local.txt', 'http://[::ffff:a00:1]/', 'http://[::127.0.0.1]/',
    'http://[64:ff9b::a00:1]/', 'http://[2002:7f00:1::]/', 'http://[2001::1]/', 'http://[fec0::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[ff02::1]/',
  ])('refuses %s', async (url) => { await expect(checkUrl(url, toPublic)).rejects.toThrow(); });

  it('refuses a name if any of its addresses is private, or it has none', async () => {
    await expect(checkUrl('https://a.example/', async () => [PUBLIC, '192.168.1.1'])).rejects.toThrow(/Local/);
    await expect(checkUrl('https://a.example/', async () => ['::ffff:7f00:1'])).rejects.toThrow(/Local/);
    await expect(checkUrl('https://a.example/', async () => [])).rejects.toThrow();
    await expect(checkUrl('https://a.example/', toPublic)).resolves.toMatchObject({ addresses: [PUBLIC] });
  });
});

describe('fetching', () => {
  it('connects to the addresses it checked: a name that answers differently next time changes nothing', async () => {
    const resolve = vi.fn().mockResolvedValueOnce([PUBLIC]).mockResolvedValue(['127.0.0.1']);
    const request = vi.fn<PinnedRequest>(answer(200, { 'content-type': 'text/xml' }, '<rss/>'));
    expect(await safeFetchText('https://rebind.example/feed', { resolve, request })).toMatchObject({ status: 200, body: '<rss/>' });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0].addresses).toEqual([PUBLIC]);
  });

  it.each(['http://127.0.0.1/admin', 'http://[::ffff:7f00:1]/admin', 'http://inside.example/'])('checks every redirect: %s', async (location) => {
    const resolve = async (host: string) => (host === 'inside.example' ? ['10.0.0.1'] : [PUBLIC]);
    const request = vi.fn<PinnedRequest>().mockImplementationOnce(answer(302, { location: 'https://second.example/' })).mockImplementation(answer(302, { location }));
    await expect(safeFetchText('https://example.com/feed', { resolve, request })).rejects.toThrow(/Local/);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('for payments, refuses an http hop anywhere, before making it (an https start and end are not enough)', async () => {
    const request = vi.fn<PinnedRequest>()
      .mockImplementationOnce(answer(302, { location: 'http://middle.example/cb' }))
      .mockImplementation(answer(302, { location: 'https://end.example/cb' }));
    await expect(safeFetchText('https://start.example/cb', { resolve: toPublic, request, httpsOnly: true })).rejects.toThrow(/Only https/);
    expect(request).toHaveBeenCalledTimes(1); // the http hop was never requested
    await expect(safeFetchText('http://start.example/', { resolve: toPublic, request, httpsOnly: true })).rejects.toThrow(/Only https/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('pins each hop of a redirect to that hop’s own addresses', async () => {
    const resolve = async (host: string) => (host === 'two.example' ? ['1.1.1.1'] : [PUBLIC]);
    const request = vi.fn<PinnedRequest>().mockImplementationOnce(answer(301, { location: 'https://two.example/feed' })).mockImplementation(answer(200, {}, 'ok'));
    expect((await safeFetchText('https://one.example/', { resolve, request })).finalUrl).toBe('https://two.example/feed');
    expect(request.mock.calls.map(([t]) => t.addresses)).toEqual([[PUBLIC], ['1.1.1.1']]);
  });

  it('gives up after too many redirects, and when the lookup hangs', async () => {
    await expect(safeFetchText('https://example.com/', { resolve: toPublic, request: answer(302, { location: '/again' }) })).rejects.toThrow(/redirects/);
    await expect(safeFetchText('https://example.com/', { resolve: () => new Promise(() => undefined), timeoutMs: 20 })).rejects.toThrow();
  });
});

describe('the pinned connection', () => {
  let server: Server | undefined;
  afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; });
  /** A real server on this machine, reached by pinning a made-up name to it (the check itself is above). */
  async function serve(handler: RequestListener): Promise<PinnedRequest> {
    server = createServer(handler);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return ({ url }, options) => requestPinned({ url: new URL(`${url.protocol}//${url.hostname}:${port}${url.pathname}`), addresses: ['127.0.0.1'] }, options);
  }

  it('goes to the given address without looking the name up, and still asks for the name', async () => {
    let host = '';
    const request = await serve((req, res) => { host = req.headers.host!; res.end('hello'); });
    expect((await safeFetchText('http://no-such-name.invalid/feed', { resolve: toPublic, request })).body).toBe('hello');
    expect(host).toMatch(/^no-such-name\.invalid:\d+$/);
  });

  it.each([['gzip', gzipSync], ['br', brotliCompressSync]] as const)('unpacks %s, and counts the size after unpacking', async (encoding, pack) => {
    const request = await serve((_req, res) => { res.setHeader('content-encoding', encoding); res.end(pack(Buffer.from('é'.repeat(50_000)))); });
    const options = { resolve: toPublic, request };
    expect((await safeFetchText('http://a.example/', options)).body).toBe('é'.repeat(50_000));
    await expect(safeFetchText('http://a.example/', { ...options, maxBytes: 50_000 })).rejects.toThrow(/too large/);
  });

  it.each(['identity', 'gzip', 'br'])('a download cut off half-way is an error, not a short feed (%s)', async (encoding) => {
    const whole = Buffer.from('<rss>'.repeat(20_000)), packed = encoding === 'gzip' ? gzipSync(whole) : encoding === 'br' ? brotliCompressSync(whole) : whole;
    const request = await serve((req, res) => {
      if (encoding !== 'identity') res.setHeader('content-encoding', encoding);
      res.write(packed.subarray(0, packed.length - 5));
      if (req.url === '/cut') setTimeout(() => res.destroy(), 30);
    });
    const options = { resolve: toPublic, request };
    await expect(safeFetchText('http://a.example/slow', { ...options, timeoutMs: 150 })).rejects.toThrow();
    await expect(safeFetchText('http://a.example/cut', options)).rejects.toThrow();
  });

  it('a body that just ends when the time is up is an error too', async () => {
    const request: PinnedRequest = async (_t, { signal }) => ({ status: 200, headers: {}, body: Readable.from((async function* () { yield Buffer.from('half'); await new Promise((r) => signal.addEventListener('abort', r)); })()) });
    await expect(safeFetchText('http://a.example/', { resolve: toPublic, request, timeoutMs: 50 })).rejects.toThrow();
  });

  it('never waits for more after “101 Switching Protocols”, or a server that hangs up or says nothing', async () => {
    const request = await serve(() => undefined);
    server!.removeAllListeners('request');
    server!.on('connection', (socket) => {
      socket.on('error', () => undefined);
      socket.once('data', (d) => {
        if (String(d).includes('/101')) socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
        else if (String(d).includes('/bare')) socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        else if (String(d).includes('/bye')) socket.end();
      });
    });
    const options = { resolve: toPublic, request, timeoutMs: 500 };
    for (const path of ['101', 'bare', 'bye', 'silent']) await expect(safeFetchText(`http://a.example/${path}`, options), path).rejects.toThrow();
  });

  it('a part that was not asked for is refused', async () => {
    const reply = (status: number, headers: Record<string, string>): PinnedRequest => async () => ({ status, headers, body: Readable.from([Buffer.from('<rss>')]) });
    for (const request of [reply(206, {}), reply(206, { 'content-range': 'bytes 0-4/99' }), reply(200, { 'content-range': 'bytes 0-4/99' })]) await expect(safeFetchText('http://a.example/', { resolve: toPublic, request })).rejects.toThrow(/part/);
  });

  it('stops at the size limit, the time limit, a broken body and a dead host', async () => {
    const request = await serve((req, res) => {
      if (req.url === '/big') res.end('x'.repeat(5000));
      else if (req.url === '/broken') { res.setHeader('content-encoding', 'gzip'); res.end('not gzip'); }
      else res.write('slow');
    });
    const options = { resolve: toPublic, request };
    await expect(safeFetchText('http://a.example/big', { ...options, maxBytes: 1000 })).rejects.toThrow(/too large/);
    await expect(safeFetchText('http://a.example/broken', options)).rejects.toThrow();
    await expect(safeFetchText('http://a.example/slow', { ...options, timeoutMs: 100 })).rejects.toThrow();
    server!.closeAllConnections(); server!.close();
    await expect(safeFetchText('http://a.example/', options)).rejects.toThrow();
  });
});

describe('the payment-details fetch: https before any lookup, UTF-8 only', () => {
  it('an http redirect is refused before its host name is looked up (DNS learns nothing)', async () => {
    const resolve = vi.fn(async (_host: string) => [PUBLIC]);
    const request = vi.fn<PinnedRequest>().mockImplementation(answer(302, { location: 'http://sub7f3k9q2token.feeds.example.com/feed' }));
    await expect(safeFetchText('https://start.example/feed', { resolve, request, httpsOnly: true })).rejects.toThrow(/Only https/);
    expect(resolve.mock.calls.map((c) => c[0])).toEqual(['start.example']);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('noRedirects (a NIP-05 lookup): a redirect, even to https, is refused and never followed', async () => {
    const resolve = vi.fn(async (_host: string) => [PUBLIC]);
    const request = vi.fn<PinnedRequest>().mockImplementation(answer(302, { location: 'https://other.example/.well-known/nostr.json?name=alice' }));
    await expect(safeFetchText('https://pay.example.com/.well-known/nostr.json?name=alice', { resolve, request, httpsOnly: true, noRedirects: true })).rejects.toThrow(/redirect, which this request does not follow/);
    expect(resolve.mock.calls.map((c) => c[0])).toEqual(['pay.example.com']);
    expect(request).toHaveBeenCalledTimes(1);
  });

  const bytes = (...parts: Array<string | number[] | Buffer>) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p))));
  const fetchAs = (body: Buffer, contentType?: string) => safeFetchText('https://example.com/feed', {
    resolve: toPublic, httpsOnly: true, utf8Only: true,
    request: async () => ({ status: 200, headers: contentType ? { 'content-type': contentType } : {}, body: Readable.from([body]) }),
  });

  it('C3 A9 under a windows-1252 charset is refused (the general decoder would read “é”; that charset says “Ã©”)', async () => {
    const body = bytes('<rss><channel><item><guid>', [0xc3, 0xa9], '</guid></item></channel></rss>');
    await expect(fetchAs(body, 'application/rss+xml; charset=windows-1252')).rejects.toThrow(/not UTF-8/);
    await expect(fetchAs(bytes('<?xml version="1.0" encoding="windows-1252"?>', body))).rejects.toThrow(/not UTF-8/);
    expect((await safeFetchText('https://example.com/feed', { resolve: toPublic, request: async () => ({ status: 200, headers: { 'content-type': 'text/xml; charset=windows-1252' }, body: Readable.from([body]) }) })).body).toContain('é');
  });

  it('UTF-8 is read when everything agrees: a BOM or none, a UTF-8 declaration or none, a utf-8 charset or none', async () => {
    const rss = '<rss><channel><title>Café</title></channel></rss>';
    expect((await fetchAs(bytes(rss))).body).toBe(rss);
    expect((await fetchAs(bytes([0xef, 0xbb, 0xbf], rss), 'application/xml; charset=UTF-8')).body).toBe(rss);
    expect((await fetchAs(bytes(`<?xml version="1.0" encoding="utf-8"?>${rss}`), 'application/xml')).body).toContain('Café');
  });

  it('the Content-Type is read structurally: a charset inside a quoted parameter is not the charset', async () => {
    const rss = '<rss><channel><title>Café</title></channel></rss>';
    // The reviewer's case: a quoted profile naming another charset, then charset=utf-8: accepted.
    expect((await fetchAs(bytes(rss), 'application/rss+xml; profile="x; charset=us-ascii"; charset=utf-8')).body).toBe(rss);
    // And the reverse: utf-8 only inside the quotes, windows-1252 the real one: refused.
    await expect(fetchAs(bytes(rss), 'application/rss+xml; profile="x; charset=utf-8"; charset=windows-1252')).rejects.toThrow(/not UTF-8/);
    expect((await fetchAs(bytes(rss), 'application/rss+xml; CHARSET="UTF-8"')).body).toBe(rss);
  });

  it('a charset the parser can’t read (`charset =windows-1252`) is refused, never taken as none', async () => {
    await expect(fetchAs(bytes('<rss>Café</rss>'), 'application/rss+xml; charset =windows-1252')).rejects.toThrow(/charset can’t be read/);
  });

  it('as many header fields as Node collects: refused (a second Content-Type could be past them)', async () => {
    const request: PinnedRequest = async () => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body: Readable.from([Buffer.from('<rss/>')]), contentTypeFields: 1, headersCapped: true });
    await expect(safeFetchText('https://example.com/feed', { resolve: toPublic, httpsOnly: true, utf8Only: true, request })).rejects.toThrow(/too many headers/);
    // The real transport: 2,000 fields reach the limit; 1,900 (with the server's own few) don't.
    for (const [fields, capped] of [[MAX_HEADER_FIELDS - 100, false], [MAX_HEADER_FIELDS, true]] as const) {
      const server = createServer((_req, res) => { res.setHeader('content-type', 'application/rss+xml; charset=utf-8'); res.setHeader('x', Array<string>(fields).fill('1')); res.end('<rss/>'); });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      try {
        const port = (server.address() as AddressInfo).port;
        const got = await requestPinned({ url: new URL(`http://test.example:${port}/`), addresses: ['127.0.0.1'] }, { headers: {}, signal: AbortSignal.timeout(5000) });
        got.body.resume();
        expect(got.headersCapped).toBe(capped);
      } finally { server.close(); }
    }
  });

  it('two Content-Type header fields are refused (Node keeps only the first)', async () => {
    const request: PinnedRequest = async () => ({ status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' }, body: Readable.from([Buffer.from('<rss/>')]), contentTypeFields: 2 });
    await expect(safeFetchText('https://example.com/feed', { resolve: toPublic, httpsOnly: true, utf8Only: true, request })).rejects.toThrow(/two Content-Types/);
    // The real transport counts them from the raw headers.
    const server = createServer((_req, res) => { res.setHeader('content-type', ['application/rss+xml; charset=utf-8', 'text/xml; charset=windows-1252']); res.end('<rss/>'); });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const port = (server.address() as AddressInfo).port;
      const got = await requestPinned({ url: new URL(`http://test.example:${port}/`), addresses: ['127.0.0.1'] }, { headers: {}, signal: AbortSignal.timeout(5000) });
      got.body.resume();
      expect(got.contentTypeFields).toBe(2);
      expect(got.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
    } finally { server.close(); }
  });

  it('a Content-Type that won’t parse, or names its charset twice, is refused', async () => {
    const rss = bytes('<rss/>');
    await expect(fetchAs(rss, 'not a type')).rejects.toThrow(/type can’t be read/);
    await expect(fetchAs(rss, 'application/xml; charset=utf-8; charset=windows-1252')).rejects.toThrow(/charset twice/);
    await expect(fetchAs(rss, 'application/xml; charset=utf-8; Charset=utf-8')).rejects.toThrow(/charset twice/);
  });

  it('only `<?xml` and whitespace at the very start is a declaration: an xml-stylesheet instruction isn’t, and a long one is read to its end', async () => {
    const rss = '<rss><channel><title>Café</title></channel></rss>';
    // A stylesheet instruction first (no declaration): its attributes are not an encoding.
    const styled = `<?xml-stylesheet type="text/xsl" encoding="windows-1252" href="s.xsl"?>${rss}`;
    expect((await fetchAs(bytes(styled))).body).toBe(styled);
    // A UTF-8 declaration that ends past byte 200 (but within 1 KB).
    const long = `<?xml version="1.0"${' '.repeat(300)}encoding="UTF-8"?>${rss}`;
    expect((await fetchAs(bytes(long))).body).toBe(long);
    // One that doesn't end within 1 KB can't be read: refused.
    await expect(fetchAs(bytes(`<?xml version="1.0"${' '.repeat(1100)}encoding="UTF-8"?>${rss}`))).rejects.toThrow(/declaration can’t be read/);
    // After a BOM it is still the declaration.
    await expect(fetchAs(bytes([0xef, 0xbb, 0xbf], '<?xml version="1.0" encoding="windows-1252"?>', rss))).rejects.toThrow(/not UTF-8/);
  });

  it('bytes that aren’t UTF-8, or UTF-16, are refused', async () => {
    await expect(fetchAs(bytes('<rss>', [0xff], '</rss>'))).rejects.toThrow(/not UTF-8/);
    await expect(fetchAs(Buffer.from('﻿<rss/>', 'utf16le'))).rejects.toThrow(/not UTF-8/);
    await expect(fetchAs(bytes('<?xml version="1.0" encoding="UTF-16"?><rss/>'))).rejects.toThrow(/not UTF-8/);
  });
});
