// Adapted from sofa-launcher's tests/piggy-pairing.test.ts (same rules). No wallet is ever reached: `add` is a fake.
// @vitest-environment node
import { request } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { hexBytes } from '../server/payments/nwc-uri.ts';
import {
  MAX_PAIRING_BODY, MAX_PAIRING_FAILURES, PAIRING_FIELD, PAIRING_HEADERS, PairingSession, WalletPairing,
  defaultRouteInterfaces, pairingClosedMessage, peerAllowed, pickLanIPv4, type PairingCloseReason, type PairingOptions,
} from '../server/payments/pairing.ts';
import type { AddResult } from '../server/payments/wallet-file.ts';

// Obviously fake keys, made for these tests: never a real wallet.
const CLIENT_SECRET = '33'.repeat(32);
const WALLET_PUBKEY = getPublicKey(hexBytes('44'.repeat(32)));
const NWC = `nostr+walletconnect://${WALLET_PUBKEY}?relay=${encodeURIComponent('wss://relay.example.com')}&secret=${CLIENT_SECRET}`;

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** A raw request (fetch would refuse to send some of these, and hides connection errors). */
function send(port: number, path: string, opts: { method?: string; body?: string | Buffer; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { Connection: 'close', ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', fail);
    });
    req.on('error', fail);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const form = (value: string) => ({
  method: 'POST', body: new URLSearchParams({ [PAIRING_FIELD]: value }).toString(),
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
});

describe('wallet pairing session', () => {
  let logs: string[];
  let consoleLines: string[];
  let sessions: PairingSession[];
  let add: ReturnType<typeof vi.fn<(uri: string, stillWanted: () => boolean) => Promise<AddResult>>>;
  let onAdded: ReturnType<typeof vi.fn<() => void>>;
  let onClosed: ReturnType<typeof vi.fn<(reason: PairingCloseReason) => void>>;

  beforeEach(() => {
    logs = []; consoleLines = []; sessions = [];
    add = vi.fn<(uri: string, stillWanted: () => boolean) => Promise<AddResult>>(async () => ({ ok: true, label: 'abcdef01…' }));
    onAdded = vi.fn<() => void>();
    onClosed = vi.fn<(reason: PairingCloseReason) => void>();
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { consoleLines.push(args.map(String).join(' ')); });
    }
  });
  afterEach(() => { for (const s of sessions) s.close('left'); vi.restoreAllMocks(); });

  async function open(extra: Partial<PairingOptions> = {}): Promise<PairingSession> {
    const s = await PairingSession.open({ host: '127.0.0.1', port: 0, add, onAdded, onClosed, log: (l) => logs.push(l), ...extra });
    sessions.push(s);
    return s;
  }
  const path = (s: PairingSession) => `/pair/${s.token}`;
  const expectStrictHeaders = (r: Reply) => {
    for (const [name, value] of Object.entries(PAIRING_HEADERS)) expect(r.headers[name.toLowerCase()], name).toBe(value);
  };

  it('has a fresh 128-bit token in a /pair/ address on the LAN address', async () => {
    const a = await open();
    const b = await open();
    expect(a.token).toMatch(/^[0-9a-f]{32}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.url).toBe(`http://127.0.0.1:${a.port}/pair/${a.token}`);
    expect(logs[0]).toBe(`Wallet pairing: open on 127.0.0.1:${a.port}`);
  });

  it('serves a self-contained page for the right token, with strict headers', async () => {
    const s = await open();
    const r = await send(s.port, path(s));
    expect(r.status).toBe(200);
    expectStrictHeaders(r);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['content-type']).toMatch(/^text\/html/);
    expect(r.body).toContain(`name="${PAIRING_FIELD}"`);
    expect(r.body).toContain('Paste your wallet connection (nostr+walletconnect://…)');
    expect(r.body).toContain('Nostr Wallet Connect');
    // Plain about the risk: unencrypted on the network, own Wi-Fi only, a budget of its own in the wallet.
    expect(r.body).toContain('without encryption');
    expect(r.body).toContain('Never do this on guest or public Wi-Fi');
    expect(r.body).toContain('<b>a budget of its own</b>');
    expect(r.body).toMatch(/<form method="post"/);
    expect(r.body).not.toMatch(/<script|<link|src=|https?:\/\//i); // nothing fetched, nothing run
    expect(r.body).not.toContain(s.token);
  });

  it('answers a wrong, partial, longer or missing token with a bare 404 (headers too)', async () => {
    const s = await open();
    const wrong = s.token.replace(/^./, (c) => (c === '0' ? '1' : '0'));
    for (const p of ['/', '/pair', '/pair/', `/pair/${wrong}`, `/pair/${s.token.slice(0, -1)}`, `/pair/${s.token}0`, `/pair/${s.token}/`, `/x/pair/${s.token}`, `/pair/${s.token.toUpperCase()}`]) {
      const r = await send(s.port, p);
      expect(r.status, p).toBe(404);
      expect(r.body, p).toBe('Not found');
      expectStrictHeaders(r);
    }
    const post = await send(s.port, `/pair/${wrong}`, form(NWC));
    expect(post.status).toBe(404);
    expect(add).not.toHaveBeenCalled();
    expect(s.isOpen).toBe(true); // a stranger's guesses don't close the owner's session
  });

  it('hands a pasted connection to the server to encrypt and save, then closes', async () => {
    const s = await open();
    const r = await send(s.port, path(s), form(`  ${NWC}\n`));
    expect(r.status).toBe(200);
    expectStrictHeaders(r);
    expect(r.body).toContain('Added: you can close this page');
    expect(add).toHaveBeenCalledExactlyOnceWith(NWC, expect.any(Function));
    expect(onAdded).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledWith('added'));
    expect(s.isOpen).toBe(false);
    await expect(send(s.port, path(s))).rejects.toThrow(); // nothing listens any more
    expect(logs).toEqual([`Wallet pairing: open on 127.0.0.1:${s.port}`, 'Wallet pairing: added', 'Wallet pairing: closed (added)']);
  });

  it('a pairing closed on the TV while the wallet is being saved tells the saver not to keep it', async () => {
    let stillWanted: (() => boolean) | null = null;
    let finish!: () => void;
    add.mockImplementation((_uri, wanted) => { stillWanted = wanted; return new Promise((ok) => { finish = () => ok({ ok: false, message: 'Adding the wallet was cancelled on the TV' }); }); });
    const s = await open();
    const reply = send(s.port, path(s), form(NWC));
    await vi.waitFor(() => expect(stillWanted).not.toBeNull());
    expect(stillWanted!()).toBe(true);
    s.close('left');
    expect(stillWanted!()).toBe(false);
    finish();
    await reply.catch(() => undefined);
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('refuses what is not a wallet connection, with tries left, without adding', async () => {
    const s = await open();
    const r = await send(s.port, path(s), form('hello'));
    expect(r.status).toBe(400);
    expectStrictHeaders(r);
    expect(r.body).toContain('That doesn’t look like a wallet connection');
    expect(r.body).toContain(`${MAX_PAIRING_FAILURES - 1} tries left`);
    expect(r.body).not.toContain('hello');
    expect(add).not.toHaveBeenCalled();
    expect(logs.at(-1)).toBe('Wallet pairing: rejected');
    expect(s.isOpen).toBe(true);
  });

  it('shows why the add itself failed (could not save, already added), counting it as a try', async () => {
    add.mockResolvedValue({ ok: false, message: 'That wallet is already added' });
    const s = await open();
    const r = await send(s.port, path(s), form(NWC));
    expect(r.status).toBe(400);
    expect(r.body).toContain('That wallet is already added');
    expect(r.body).not.toContain(CLIENT_SECRET);
    expect(onAdded).not.toHaveBeenCalled();
    expect(s.isOpen).toBe(true);
  });

  it(`closes after ${MAX_PAIRING_FAILURES} failed tries`, async () => {
    const s = await open();
    for (let i = 1; i < MAX_PAIRING_FAILURES; i++) expect((await send(s.port, path(s), form(`bad ${i}`))).status).toBe(400);
    const last = await send(s.port, path(s), form('bad again'));
    expect(last.status).toBe(429);
    expectStrictHeaders(last);
    expect(last.body).toContain('Too many tries');
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledWith('too many tries'));
    expect(s.isOpen).toBe(false);
    await expect(send(s.port, path(s), form(NWC))).rejects.toThrow();
    expect(add).not.toHaveBeenCalled();
    expect(logs.filter((l) => l === 'Wallet pairing: rejected')).toHaveLength(MAX_PAIRING_FAILURES);
  });

  it(`refuses a body over ${MAX_PAIRING_BODY} bytes, declared or streamed, as a failed try`, async () => {
    const s = await open();
    const big = `${PAIRING_FIELD}=${'a'.repeat(MAX_PAIRING_BODY)}`;
    const declared = await send(s.port, path(s), { method: 'POST', body: big, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(big.length) } });
    expect(declared.status).toBe(413);
    expectStrictHeaders(declared);
    const chunked = await send(s.port, path(s), { method: 'POST', body: big, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Transfer-Encoding': 'chunked' } });
    expect(chunked.status).toBe(413);
    expect(add).not.toHaveBeenCalled();
    expect(logs.filter((l) => l === 'Wallet pairing: rejected')).toHaveLength(2);
    // Just under the limit is read (and refused only for what it is).
    const under = `${PAIRING_FIELD}=${'a'.repeat(MAX_PAIRING_BODY - PAIRING_FIELD.length - 1)}`;
    expect((await send(s.port, path(s), { method: 'POST', body: under, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status).toBe(400);
  });

  it('expires', async () => {
    const s = await open({ ttlMs: 40 });
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledWith('expired'));
    expect(s.isOpen).toBe(false);
    await expect(send(s.port, path(s))).rejects.toThrow();
    expect(pairingClosedMessage('expired')).toMatch(/expired/);
  });

  it.each<PairingCloseReason>(['left', 'hidden', 'quit', 'screen crashed', 'replaced'])('closes when told (%s), once', async (reason) => {
    const s = await open();
    s.close(reason);
    s.close('quit');
    expect(onClosed).toHaveBeenCalledExactlyOnceWith(reason);
    expect(logs.at(-1)).toBe(`Wallet pairing: closed (${reason})`);
    await expect(send(s.port, path(s))).rejects.toThrow();
    expect(pairingClosedMessage(reason)).toBeNull(); // the TV ended it: nothing to tell the screen
  });

  it('never logs the token, the connection string or a request body', async () => {
    const s = await open();
    await send(s.port, path(s));
    await send(s.port, `/pair/${'f'.repeat(32)}`);
    await send(s.port, path(s), form('not-a-wallet-secret-body'));
    await send(s.port, path(s), form(NWC));
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalled());
    const everything = [...logs, ...consoleLines].join('\n');
    for (const secret of [s.token, CLIENT_SECRET, WALLET_PUBKEY, 'walletconnect', 'not-a-wallet-secret-body', 'relay.example.com']) expect(everything).not.toContain(secret);
    expect(logs.every((l) => /^Wallet pairing: (open on 127\.0\.0\.1:\d+|added|rejected|closed \([a-z ]+\))$/.test(l))).toBe(true);
  });

  it('turns away other methods', async () => {
    const s = await open();
    for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS']) expect((await send(s.port, path(s), { method })).status).toBe(404);
  });

  it('listens on the advertised address only, not every interface', async () => {
    const s = await open();
    expect((await send(s.port, path(s))).status).toBe(200);
    // 127.0.0.2 reaches this machine too: a 0.0.0.0 listener would answer it.
    await expect(new Promise((ok, fail) => {
      const req = request({ host: '127.0.0.2', port: s.port, path: path(s) }, ok);
      req.on('error', fail);
      req.end();
    })).rejects.toThrow(/ECONNREFUSED/);
  });

  it('says plainly when the port is taken', async () => {
    const first = await open();
    await expect(open({ port: first.port })).rejects.toThrow(new RegExp(`Port ${first.port} is in use.*WALLET_PAIRING_PORT`));
  });
});

describe('one pairing session at a time', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());

  const manager = (address: string | null = '127.0.0.1', onClosed = vi.fn(), leaseMs?: number) => new WalletPairing({
    port: () => 0, address: () => address, leaseMs,
    add: async () => ({ ok: true, label: 'abcdef01…' }), onAdded: vi.fn(), onClosed, log: () => undefined,
  });
  const portOf = (url: string) => Number(new URL(url).port);

  it('closes the first when a second opens, and only the new address works', async () => {
    const onClosed = vi.fn();
    const p = manager('127.0.0.1', onClosed);
    const a = await p.open();
    const b = await p.open();
    if (!a.ok || !b.ok) throw new Error('should open');
    expect(onClosed).toHaveBeenCalledExactlyOnceWith('replaced');
    expect(a.url).not.toBe(b.url);
    await expect(send(portOf(a.url), new URL(a.url).pathname)).rejects.toThrow();
    expect((await send(portOf(b.url), new URL(b.url).pathname)).status).toBe(200);
    p.close('left');
    expect(onClosed).toHaveBeenLastCalledWith('left');
    await expect(send(portOf(b.url), new URL(b.url).pathname)).rejects.toThrow();
  });

  it('closes one that finishes starting after it was cancelled', async () => {
    const onClosed = vi.fn();
    const p = manager('127.0.0.1', onClosed);
    const opening = p.open();
    p.close('left');
    expect(await opening).toEqual({ ok: false, message: 'Pairing was cancelled' });
    expect(onClosed).toHaveBeenCalledExactlyOnceWith('replaced');
  });

  it('closes when the TV’s screen stops renewing it (the page went away without a word)', async () => {
    const onClosed = vi.fn();
    const p = manager('127.0.0.1', onClosed, 150);
    const a = await p.open();
    if (!a.ok) throw new Error('should open');
    for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 80)); expect(p.renew(a.session)).toBe(true); }
    expect(p.renew('another screen')).toBe(false); // an old screen's renewals keep nothing open
    p.close('left', 'another screen');
    expect(p.isOpen).toBe(true);
    expect(p.isOpen).toBe(true);
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledWith('screen crashed'), { timeout: 1000 });
    expect(p.isOpen).toBe(false);
    await expect(send(portOf(a.url), new URL(a.url).pathname)).rejects.toThrow();
  });

  it('says so when this PC has no home-network address', async () => {
    const r = await manager(null).open();
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/no home-network address/) });
  });
});

describe('the LAN address', () => {
  const v4 = (address: string, internal = false): NetworkInterfaceInfo => ({ address, family: 'IPv4', internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` });
  const v6 = (address: string): NetworkInterfaceInfo => ({ address, family: 'IPv6', internal: false, netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', cidr: `${address}/64`, scopeid: 0 });
  const ROUTES = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'wlp2s0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0',
    'enp3s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    'docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    'enp3s0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
  ].join('\n');
  const IFACES = {
    lo: [v4('127.0.0.1', true)],
    docker0: [v4('172.17.0.1')],
    wlp2s0: [v6('fe80::1'), v4('192.0.2.20')],
    enp3s0: [v6('fe80::2'), v4('192.0.2.10')],
  };

  it('reads the default routes, lowest metric first', () => {
    expect(defaultRouteInterfaces(ROUTES)).toEqual(['enp3s0', 'wlp2s0']);
    expect(defaultRouteInterfaces(null)).toEqual([]);
    expect(defaultRouteInterfaces('Iface\tDestination\nbroken')).toEqual([]);
  });

  it("prefers the default route's interface, IPv4 only", () => {
    expect(pickLanIPv4(IFACES, ROUTES)).toBe('192.0.2.10');
  });

  it('never picks a VPN or virtual interface, even on the default route', () => {
    for (const vpn of ['tun0', 'wg0', 'tailscale0', 'docker0', 'br-1a2b', 'veth12', 'virbr0']) {
      const routes = `Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n${vpn}\t00000000\t00000000\t0001\t0\t0\t0\t00000000\nenp3s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000`;
      expect(pickLanIPv4({ [vpn]: [v4('10.8.0.2')], enp3s0: [v4('192.0.2.10')] }, routes), vpn).toBe('192.0.2.10');
      expect(pickLanIPv4({ [vpn]: [v4('10.8.0.2')] }, routes), vpn).toBeNull();
    }
  });

  it('falls back to a real interface (private ranges first), never loopback, link-local or Docker', () => {
    expect(pickLanIPv4({ lo: [v4('127.0.0.1', true)], docker0: [v4('172.17.0.1')], eth0: [v4('169.254.3.4'), v4('192.168.50.7')] }, null)).toBe('192.168.50.7');
    expect(pickLanIPv4({ eth0: [v4('203.0.113.5')], wlan0: [v4('10.1.2.3')] }, null)).toBe('10.1.2.3');
    expect(pickLanIPv4({ lo: [v4('127.0.0.1', true)], eth0: [v6('fe80::1')], docker0: [v4('172.17.0.1')] }, null)).toBeNull();
  });
});

describe('who may open the page', () => {
  it('lets in private and link-local IPv4 devices, IPv4-mapped too', () => {
    for (const ip of ['10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.20', '169.254.10.20', '::ffff:192.168.1.20', '::FFFF:10.1.2.3', '::ffff:169.254.1.1']) {
      expect(peerAllowed(ip, '192.0.2.10'), ip).toBe(true);
    }
  });

  it('turns away public, CGNAT, IPv6, loopback (unless the page is on loopback) and malformed addresses', () => {
    for (const ip of [undefined, '', '8.8.8.8', '203.0.113.9', '172.15.0.1', '172.32.0.1', '100.64.0.1', '192.169.0.1', '127.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:8.8.8.8', '192.168.1.256', '192.168.1', '10.0.0.5.evil']) {
      expect(peerAllowed(ip, '192.168.0.10'), String(ip)).toBe(false);
    }
    expect(peerAllowed('127.0.0.1', '127.0.0.1')).toBe(true);
  });
});
