// @vitest-environment node
/**
 * The wallet kept by the server: added from a phone, encrypted at rest, removed at once; the
 * 24-hour budget; QR boosts. Fakes only: the keyring, the wallet (MockWallet), the Lightning
 * addresses and the clock. No real wallet, relay or Lightning address is contacted.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '../server/api.ts';
import type { Env } from '../server/env.ts';
import type { ClockSources } from '../server/payments/clock.ts';
import { fileKeys, keyringKeys, type KeyStore, type ToolResult } from '../server/payments/keys.ts';
import { MockWallet } from '../server/payments/mock-wallet.ts';
import { hexBytes, type NwcConnection } from '../server/payments/nwc-uri.ts';
import { PAIRING_FIELD } from '../server/payments/pairing.ts';
import { CLOCK_NOT_SET, MAX_QR_MS, QrBoosts, QrRefused } from '../server/payments/qr.ts';
import { clockSynced } from '../server/payments/clock-sync.ts';
import { PaymentService } from '../server/payments/service.ts';
import { WalletFile, walletLockName, type WalletFileOptions } from '../server/payments/wallet-file.ts';
import type { FetchedText } from '../server/safe-fetch.ts';
import { unusableValue, VALUE_FORMAT, type ValueBlock } from '../src/lib/value.ts';
import { sha256, signedInvoice } from './invoice-fixtures.ts';
import { METADATA, metadataFor } from './lnurl-fixtures.ts';

// Obviously fake keys, made for these tests: never a real wallet.
const SECRET = '33'.repeat(32);
const WALLET_PUBKEY = getPublicKey(hexBytes('44'.repeat(32)));
const NWC = `nostr+walletconnect://${WALLET_PUBKEY}?relay=${encodeURIComponent('wss://relay.example.com')}&secret=${SECRET}`;
const SECRETS = [SECRET, WALLET_PUBKEY, 'walletconnect', 'relay.example.com'];

const HOST = `02${'a'.repeat(64)}`;
const keysend: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [{ name: 'Host', type: 'node', address: HOST, split: 100, fee: false }] };
const meta = { podcast: 'A Show', episode: 'One', feedUrl: 'https://example.com/feed' };

/** A keyring in memory; `broken`: like a PC without one; `stuck`: it won't delete (locked, say). */
function memoryKeyring(broken = false): KeyStore & { calls: string[]; stuck: boolean; has: () => boolean } {
  let key: Buffer | null = null;
  const calls: string[] = [];
  return {
    kind: 'keyring', calls, stuck: false,
    has: () => key !== null,
    async get() { calls.push('get'); return key; },
    async create() { calls.push('create'); if (broken) throw new Error('No keyring'); key = randomBytes(32); return key; },
    async forget() { calls.push('forget'); if (this.stuck) throw new Error('The keyring still has the key'); key = null; },
  };
}

/** The PC's clocks, set by hand. */
function fakeClock() {
  const c = { wall: Date.UTC(2026, 11, 10, 20), uptime: 1000, boot: 'boot-1' };
  const sources: ClockSources = { wall: () => c.wall, uptime: () => c.uptime, boot: () => c.boot };
  return { c, sources, pass: (ms: number) => { c.wall += ms; c.uptime += ms / 1000; } };
}

let dir: string;
let printed: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sofa-wallet-'));
  printed = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
});
/** Wallet files opened by a test: closed after it (they hold the folder's lock). */
const opened: WalletFile[] = [];
const openFile = async (opts: Partial<WalletFileOptions> = {}) => {
  const file = await WalletFile.open(join(dir, 'wallet.json'), { keyring: memoryKeyring(), fallback: fileKeys(join(dir, 'wallet.key')), newWallet: () => new MockWallet(), ...opts });
  opened.push(file);
  return file;
};
afterEach(() => { for (const f of opened.splice(0)) f.close(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const walletJson = () => readFileSync(join(dir, 'wallet.json'), 'utf8');
const mode = (path: string) => statSync(path).mode & 0o777;

// ---- the whole API, over HTTP, as the page and the phone use it ---------------------------

interface Harness { call: (method: string, path: string, body?: unknown) => Promise<{ status: number; text: string; json: any }>; server: Server; keyring: ReturnType<typeof memoryKeyring>; wallet: MockWallet; opened: NwcConnection[]; close: () => void }

async function startApi(opts: { keyring?: ReturnType<typeof memoryKeyring>; wallet?: MockWallet; budget?: number; lnurl?: Record<string, unknown>; fetched?: string[]; clockSynced?: () => Promise<boolean> } = {}): Promise<Harness> {
  const env: Env = { port: 0, country: 'gb', dailyBudgetSats: opts.budget ?? 1000, nostrRelays: [], dataDir: dir, sofaSocket: null };
  const keyring = opts.keyring ?? memoryKeyring();
  const wallet = opts.wallet ?? new MockWallet();
  const opened: NwcConnection[] = [];
  let hosts: string[] = [];
  const fetchText = async (url: string, options?: { httpsOnly?: boolean }): Promise<FetchedText> => {
    opts.fetched?.push(url);
    // Every payment fetch must ask for https on each hop (safe-fetch.ts refuses an http redirect).
    if (!options?.httpsOnly) throw new Error(`fetched without httpsOnly: ${url}`);
    if (!(url in (opts.lnurl ?? {}))) throw new Error(`no fake for ${url}`);
    return { status: 200, contentType: 'application/json', body: JSON.stringify(opts.lnurl![url]), finalUrl: url };
  };
  const api = createApi({
    env, version: 't', allowedHosts: () => hosts, features: { qrBoosts: true, wallet: true }, fetchText,
    paymentFakes: { keyring, newWallet: (conn) => { opened.push(conn); return wallet; }, lanAddress: () => '127.0.0.1', pairingPort: 0, clockSynced: opts.clockSynced ?? (async () => true) },
  });
  const server = createServer((req, res) => { void api(req, res).then((handled) => { if (!handled) { res.statusCode = 404; res.end(); } }); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as { port: number }).port;
  hosts = [`127.0.0.1:${port}`];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'x-sofa-podcasts': '1', origin: `http://127.0.0.1:${port}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json };
  };
  return { call, server, keyring, wallet, opened, close: () => { api.close(); server.closeAllConnections(); server.close(); } };
}

/** The phone: open the page from the TV's QR code, paste, Add. */
async function pasteOnPhone(url: string, text: string): Promise<number> {
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ [PAIRING_FIELD]: text }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  await res.text();
  return res.status;
}

async function addWallet(h: Harness) {
  const pairing = await h.call('POST', '/api/wallet/pairing');
  expect(pairing.json).toMatchObject({ ok: true, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/pair\/[0-9a-f]{32}$/) });
  expect(await pasteOnPhone(pairing.json.url, NWC)).toBe(200);
  return pairing;
}

describe('the wallet, kept by the server', () => {
  it('is added from the phone, kept encrypted, and its connection string never comes back out', async () => {
    const h = await startApi();
    const replies: string[] = [];
    const call = async (method: string, path: string, body?: unknown) => { const r = await h.call(method, path, body); replies.push(r.text); return r; };
    try {
      expect((await call('GET', '/api/wallet')).json).toMatchObject({ configured: false, enabled: false, dailyBudgetSats: 1000 });
      expect(h.keyring.calls).toEqual([]); // nothing asks the keyring until a wallet is added
      replies.push(JSON.stringify(await addWallet(h)));
      const status = (await call('GET', '/api/wallet')).json;
      expect(status).toMatchObject({ configured: true, keptIn: 'keyring', enabled: false, pairing: false });
      expect(status.walletLabel).toMatch(/…/);
      // The file: owner-only, and the string only encrypted in it.
      expect(mode(join(dir, 'wallet.json'))).toBe(0o600);
      for (const s of SECRETS) expect(walletJson()).not.toContain(s);
      // It still pays (decrypted only to pay).
      await call('POST', '/api/wallet/settings', { enabled: true });
      const prepared = (await call('POST', '/api/boost/prepare', { sats: 100, value: keysend, meta })).json;
      expect((await call('POST', '/api/boost/confirm', { confirmId: prepared.confirmId })).json).toMatchObject({ paidSats: 100 });
      expect(h.opened.map((c) => c.secret)).toEqual([SECRET]);
      expect(h.wallet.calls).toHaveLength(1);
      // Nowhere else: not in a reply, not in the log.
      for (const s of SECRETS) {
        expect(replies.join('\n')).not.toContain(s);
        expect(printed.join('\n')).not.toContain(s);
      }
    } finally { h.close(); }
  });

  it('keeps the key in a 0600 file when there is no keyring, separate from the wallet', async () => {
    const keyring = memoryKeyring(true);
    const file = await openFile({ keyring });
    expect(await file.add(NWC)).toMatchObject({ ok: true });
    expect(file.info()).toMatchObject({ keptIn: 'file' });
    expect(mode(join(dir, 'wallet.key'))).toBe(0o600);
    expect(mode(join(dir, 'wallet.json'))).toBe(0o600);
    const key = readFileSync(join(dir, 'wallet.key'), 'utf8').trim();
    expect(walletJson()).not.toContain(key);
    for (const s of SECRETS) expect(walletJson()).not.toContain(s);
    // Without the key the file is no use.
    rmSync(join(dir, 'wallet.key'));
    await expect(file.info().open()).rejects.toThrow(/could not be unlocked/);
  });

  it('“Remove wallet” deletes it at once: the wallet, its key, and payments stop', async () => {
    const h = await startApi();
    try {
      await addWallet(h);
      await h.call('POST', '/api/wallet/settings', { enabled: true });
      const prepared = (await h.call('POST', '/api/boost/prepare', { sats: 100, value: keysend, meta })).json;
      expect((await h.call('DELETE', '/api/wallet')).json).toMatchObject({ configured: false, enabled: false, walletLabel: null });
      expect(JSON.parse(walletJson()).wallet).toBeNull();
      expect(h.keyring.calls.at(-1)).toBe('forget');
      expect((await h.call('POST', '/api/boost/confirm', { confirmId: prepared.confirmId })).status).toBe(400);
      expect((await h.call('POST', '/api/boost/prepare', { sats: 100, value: keysend, meta })).json.error).toMatch(/switched off|No wallet/);
      expect(h.wallet.calls).toHaveLength(0);
    } finally { h.close(); }
  });

  it('a key the keyring won’t delete yet is remembered, said on the TV, and deleted when it can be', async () => {
    const keyring = memoryKeyring();
    const h = await startApi({ keyring });
    try {
      await addWallet(h);
      keyring.stuck = true;
      const removed = (await h.call('DELETE', '/api/wallet')).json;
      expect(removed).toMatchObject({ configured: false, problem: expect.stringMatching(/key is still in the keyring/) });
      expect(JSON.parse(walletJson())).toMatchObject({ wallet: null, forgetKey: 'keyring' });
      expect(keyring.has()).toBe(true);
    } finally { h.close(); }
    // After a restart it is still remembered, and deleted once the keyring lets it.
    keyring.stuck = false;
    const again = await startApi({ keyring });
    try {
      // Tried again as the server starts.
      await vi.waitFor(() => expect(keyring.has()).toBe(false));
      expect((await again.call('GET', '/api/wallet')).json.problem).toBeNull();
      expect(JSON.parse(walletJson()).forgetKey).toBeNull();
    } finally { again.close(); }
  });

  it('the keyring’s key counts as deleted only when secret-tool positively says it is gone', async () => {
    const answers = (lookup: ToolResult) => async (args: string[]): Promise<ToolResult> => (args[0] === 'lookup' ? lookup : { exitCode: 0, stdout: '', stderr: '' });
    await expect(keyringKeys(dir, answers({ exitCode: 1, stdout: '', stderr: '' })).forget()).resolves.toBeUndefined(); // ran, found nothing
    for (const unknown of [
      { exitCode: null, stdout: '', stderr: '' }, // secret-tool missing, or timed out
      { exitCode: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus without X11' }, // couldn't ask
      { exitCode: 2, stdout: '', stderr: '' },
      { exitCode: 0, stdout: Buffer.alloc(32).toString('base64'), stderr: '' }, // still there
      { exitCode: 0, stdout: 'something else', stderr: '' },
    ]) await expect(keyringKeys(dir, answers(unknown)).forget(), JSON.stringify(unknown)).rejects.toThrow();
  });

  it('one wallet at a time, and a wallet file it cannot read stops payments rather than starting afresh', async () => {
    const h = await startApi();
    try {
      await addWallet(h);
      expect((await h.call('POST', '/api/wallet/pairing')).json.error).toMatch(/already has a wallet/);
    } finally { h.close(); }
    writeFileSync(join(dir, 'wallet.json'), '{ not json');
    const broken = await startApi();
    try {
      expect((await broken.call('GET', '/api/wallet')).json).toMatchObject({ configured: false, problem: expect.stringMatching(/could not be read/) });
      expect((await broken.call('POST', '/api/wallet/pairing')).json.error).toMatch(/could not be read/);
      expect((await broken.call('POST', '/api/wallet/settings', { enabled: true })).json.error).toMatch(/could not be read/);
      expect(readFileSync(join(dir, 'wallet.json'), 'utf8')).toBe('{ not json'); // left for the owner to look at
    } finally { broken.close(); }
  });

  it('adds one wallet at a time, even when two arrive together', async () => {
    const keyring = memoryKeyring();
    const file = await openFile({ keyring });
    const [a, b] = await Promise.all([file.add(NWC), file.add(NWC)]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(keyring.calls.filter((c) => c === 'create')).toHaveLength(1);
    await expect(file.info().open()).resolves.toBeInstanceOf(MockWallet);
  });

  it('a wallet whose adding was cancelled on the TV is not saved, and its new key is deleted', async () => {
    const keyring = memoryKeyring();
    const file = await openFile({ keyring });
    const before = file.generation;
    expect(await file.add(NWC, () => false)).toMatchObject({ ok: false, message: expect.stringMatching(/cancelled/) });
    expect(file.info().label).toBeNull();
    expect(keyring.has()).toBe(false);
    expect(file.generation).toBe(before);
    expect(existsSync(join(dir, 'wallet.json'))).toBe(false);
  });

  it('add and remove take turns; each changes the wallet’s generation', async () => {
    const file = await openFile();
    const g0 = file.generation;
    const [added] = await Promise.all([file.add(NWC), file.remove()]);
    expect(added.ok).toBe(true);
    expect(file.info().label).toBeNull(); // the remove ran after the add, not in the middle of it
    expect(file.generation).toBe(g0 + 2);
  });

  it('one writer at a time, held by the kernel: another process holding the folder’s lock can’t add, remove or pay', async () => {
    const first = await startApi();
    try {
      await addWallet(first);
      await first.call('POST', '/api/wallet/settings', { enabled: true });
    } finally { first.close(); }
    const saved = walletJson();
    // Another process (a dev server, say) binds the lock first.
    const other = spawn(process.execPath, ['-e', `require('net').createServer().listen(Buffer.from(process.argv[1], 'hex').toString(), () => console.log('ready'))`, Buffer.from(walletLockName(dir)).toString('hex')]);
    try {
      await new Promise<void>((ok, fail) => { other.stdout.once('data', () => ok()); other.once('exit', () => fail(new Error('lock holder exited'))); });
      const h = await startApi();
      try {
        expect((await h.call('GET', '/api/wallet')).json).toMatchObject({ configured: true, problem: expect.stringMatching(/Another Sofa Podcasts server/) });
        expect((await h.call('POST', '/api/boost/prepare', { sats: 100, value: keysend, meta })).json.error).toMatch(/Another Sofa Podcasts server/);
        expect((await h.call('POST', '/api/wallet/settings', { enabled: false })).status).toBe(400);
        expect((await h.call('DELETE', '/api/wallet')).status).toBe(502);
        expect(h.wallet.calls).toHaveLength(0);
        expect(h.opened).toHaveLength(0);
        expect(walletJson()).toBe(saved);
        expect(readdirSync(dir).filter((f) => /lock/.test(f))).toEqual([]); // no lock file to go stale
      } finally { h.close(); }
    } finally { other.kill('SIGKILL'); }
    // The kernel frees it the moment that process dies: the next server takes it at once.
    if (other.exitCode === null && other.signalCode === null) await new Promise((r) => other.once('exit', r));
    const next = await startApi();
    try {
      expect((await next.call('GET', '/api/wallet')).json.problem).toBeNull();
    } finally { next.close(); }
  });

  it('a server blocked by another takes over once that one has stopped, reading the file afresh first', async () => {
    const first = await startApi();
    try { await first.call('POST', '/api/wallet/settings', { dailyBudgetSats: 500 }); } finally { first.close(); }
    const other = spawn(process.execPath, ['-e', `require('net').createServer().listen(Buffer.from(process.argv[1], 'hex').toString(), () => console.log('ready'))`, Buffer.from(walletLockName(dir)).toString('hex')]);
    let h: Awaited<ReturnType<typeof startApi>> | null = null;
    try {
      await new Promise<void>((ok, fail) => { other.stdout.once('data', () => ok()); other.once('exit', () => fail(new Error('lock holder exited'))); });
      h = await startApi();
      expect((await h.call('GET', '/api/wallet')).json.problem).toMatch(/Another Sofa Podcasts server/);
      // Meanwhile the other server changed the file.
      const saved = JSON.parse(walletJson());
      writeFileSync(join(dir, 'wallet.json'), JSON.stringify({ ...saved, payments: { ...saved.payments, dailyBudgetSats: 777 } }));
    } finally { other.kill('SIGKILL'); }
    try {
      if (other.exitCode === null && other.signalCode === null) await new Promise((r) => other.once('exit', r));
      await new Promise((r) => setTimeout(r, 2100)); // tried again at most every two seconds
      const status = (await h!.call('GET', '/api/wallet')).json;
      expect(status).toMatchObject({ problem: null, dailyBudgetSats: 777 }); // the file as the other left it
      expect((await h!.call('POST', '/api/wallet/settings', { dailyBudgetSats: 600 })).status).toBe(200);
      expect(JSON.parse(walletJson()).payments.dailyBudgetSats).toBe(600);
    } finally { h?.close(); }
  }, 15_000);

  it('the keyring key is scoped to the data folder: two copies never share or delete each other’s key', async () => {
    const asked: string[][] = [];
    const tool = async (args: string[]): Promise<ToolResult> => { asked.push(args); return { exitCode: 1, stdout: '', stderr: '' }; };
    const a = join(dir, 'service'), b = join(dir, 'dev'), link = join(dir, 'service-link');
    mkdirSync(a); mkdirSync(b); symlinkSync(a, link);
    await keyringKeys(a, tool).get();
    await keyringKeys(b, tool).get();
    await keyringKeys(link, tool).get(); // the same folder by another path: the same key (its real path, as the lock uses)
    const scope = (args: string[]) => args[args.indexOf('instance') + 1];
    expect(scope(asked[0]!)).toMatch(/^[0-9a-f]{32}$/);
    expect(scope(asked[0]!)).not.toBe(scope(asked[1]!));
    expect(scope(asked[2]!)).toBe(scope(asked[0]!));
    expect(walletLockName(link)).toBe(walletLockName(a));
  });

  it('a second writer in the same process is refused, until the first lets go', async () => {
    const a = await openFile();
    const b = await openFile();
    expect(a.blocked).toBeNull();
    expect(b.blocked).toMatch(/already open in this server/);
    expect(await b.add(NWC)).toMatchObject({ ok: false });
    await expect(b.remove()).rejects.toThrow();
    a.close();
    const c = await openFile();
    expect(c.blocked).toBeNull();
  });

  it('a ledger it does not recognise stops payments (fail closed), rather than being emptied', async () => {
    const h = await startApi();
    try { await addWallet(h); await h.call('POST', '/api/wallet/settings', { enabled: true }); } finally { h.close(); }
    const good = JSON.parse(walletJson());
    const variants = [
      { ...good, payments: { ...good.payments, attempts: undefined, spends: [{ id: 'a', sats: 900, doneAt: 1 }] } }, // an older-looking ledger
      { ...good, payments: { ...good.payments, attempts: [{ id: 'a', episodeKey: 'k', title: 't', startedAt: 1, doneAt: 1, splits: [], extra: true }] } },
      { ...good, payments: { ...good.payments, attempts: [{ id: 'a', episodeKey: 'k', title: 't', startedAt: 1, doneAt: 1, splits: [{ name: 'n', address: 'a', account: null, sats: 9, ref: 'r', status: 'maybe', at: 1 }] }] } },
      { ...good, payments: { ...good.payments, attempts: undefined } },
      { ...good, version: 2 },
      { ...good, wallet: { ...good.wallet, keptIn: 'cloud' } },
    ];
    for (const v of variants) {
      writeFileSync(join(dir, 'wallet.json'), JSON.stringify(v));
      const file = await openFile();
      expect(file.blocked, JSON.stringify(v).slice(0, 80)).toMatch(/could not be read/);
      expect(() => file.state.update(() => undefined)).toThrow();
      await expect(file.info().open()).rejects.toThrow();
      expect(JSON.parse(walletJson())).toEqual(v); // left as it was, for the owner to look at
      file.close();
    }
  });

  it('closes the phone page when the TV screen is left, and only the TV’s own page may open it', async () => {
    const h = await startApi();
    try {
      const { json } = await h.call('POST', '/api/wallet/pairing');
      expect((await h.call('GET', '/api/wallet')).json.pairing).toBe(true);
      // Only the screen's own session: another (an old screen's) closes nothing.
      expect((await h.call('POST', '/api/wallet/pairing/renew', { session: 'old' })).json.pairing).toBe(false);
      await h.call('DELETE', '/api/wallet/pairing?session=old');
      expect((await h.call('POST', '/api/wallet/pairing/renew', { session: json.session })).json.pairing).toBe(true);
      await h.call('DELETE', `/api/wallet/pairing?session=${json.session}`);
      expect((await h.call('POST', '/api/wallet/pairing/renew', { session: json.session })).json.pairing).toBe(false);
      await expect(fetch(json.url)).rejects.toThrow();
      // A POST without the page's origin (another site, a script) is refused; other methods too.
      const port = (h.server.address() as { port: number }).port;
      const bare = await fetch(`http://127.0.0.1:${port}/api/wallet/pairing`, { method: 'POST', headers: { 'x-sofa-podcasts': '1' } });
      expect(bare.status).toBe(403);
      expect((await h.call('PUT', '/api/wallet')).status).toBe(405);
      expect((await h.call('GET', '/api/boost/confirm')).status).toBe(405);
      expect((await h.call('POST', '/api/qr/invoice', 'x'.repeat(70_000))).status).toBe(413);
    } finally { h.close(); }
  });
});

describe('the daily budget (the last 24 hours, kept by the server)', () => {
  /** The server (re)starting: the one before lets go of the lock first, as a stopped server does. */
  async function service(clock: ReturnType<typeof fakeClock>, budget = 1000) {
    for (const f of opened.splice(0)) f.close();
    const wallet = new MockWallet();
    const file = await openFile({ clock: clock.sources, newWallet: () => wallet });
    const svc = new PaymentService({ state: file.state, wallet: file.info, defaultDailyBudget: budget, getJson: vi.fn(), appVersion: 't', now: () => file.clock.now(), unlocked: true });
    return { file, svc, wallet };
  }
  const boost = async (svc: PaymentService, sats: number) => svc.confirm((await svc.prepareBoost({ sats, value: keysend, meta })).confirmId);

  it('setting the clock back frees nothing: not while running, not after a restart, not after a reboot', async () => {
    const clock = fakeClock();
    const first = (await service(clock));
    await first.file.add(NWC);
    first.svc.updateSettings({ enabled: true, maxPaymentSats: 1000 });
    await boost(first.svc, 900);
    clock.c.wall -= 3 * 24 * 3600_000; // two days back, while running
    expect(first.svc.status().spentSats).toBe(900);
    clock.c.uptime += 60;
    const restarted = (await service(clock)); // the server restarts
    expect(restarted.svc.status().spentSats).toBe(900);
    await expect(restarted.svc.prepareBoost({ sats: 200, value: keysend, meta })).rejects.toThrow(/budget/);
    clock.c.boot = 'boot-2'; clock.c.uptime = 30; // the PC restarts, the clock still wrong
    const rebooted = (await service(clock));
    expect(rebooted.svc.status().spentSats).toBe(900);
    expect(rebooted.wallet.calls).toHaveLength(0);
  });

  it('setting the clock forward frees nothing while the PC stays on (the README says what a reboot does)', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    await s.file.add(NWC);
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000 });
    await boost(s.svc, 900);
    clock.c.wall += 2 * 24 * 3600_000;
    expect(s.svc.status().spentSats).toBe(900);
    clock.c.uptime += 5;
    expect((await service(clock)).svc.status().spentSats).toBe(900);
    // Real time passing does free it, a day later.
    clock.pass(24 * 3600_000);
    expect((await service(clock)).svc.status().spentSats).toBe(0);
    // After a reboot the wall clock is all there is: forward then counts (documented).
    clock.c.boot = 'boot-2'; clock.c.uptime = 10;
    expect((await service(clock)).svc.status().spentSats).toBe(0);
  });

  it('survives a restart, and a cleared browser changes nothing (the page keeps no payment state)', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    await s.file.add(NWC);
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000, dailyBudgetSats: 500 });
    await boost(s.svc, 300);
    clock.c.uptime += 1;
    expect((await service(clock)).svc.status()).toMatchObject({ spentSats: 300, dailyBudgetSats: 500, enabled: true, maxPaymentSats: 1000 });
  });

  it('a boost cut off by a restart: only the split that may have gone is unresolved, by recipient; paid stays paid, unsent goes back', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    await s.file.add(NWC);
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000 });
    const three: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [
      { name: 'Paid', type: 'node', address: `02${'1'.repeat(64)}`, split: 50, fee: false },
      { name: 'Hanging', type: 'node', address: `02${'2'.repeat(64)}`, split: 30, fee: false, customKey: '696969', customValue: 'acct' },
      { name: 'Never sent', type: 'node', address: `02${'3'.repeat(64)}`, split: 20, fee: false },
    ] };
    let n = 0;
    s.wallet.slow = () => (n++ === 0 ? Promise.resolve() : new Promise(() => undefined)); // the second never answers: the server stops meanwhile
    void s.svc.confirm((await s.svc.prepareBoost({ sats: 1000, value: three, meta })).confirmId);
    await vi.waitFor(() => expect(s.wallet.calls).toHaveLength(2));
    // Every split was written down before any was sent; each step is saved as it happens.
    expect(JSON.parse(walletJson()).payments.attempts[0].splits.map((x: { name: string; status: string; sats: number; ref: string }) => [x.name, x.status, x.sats, typeof x.ref])).toEqual([
      ['Paid', 'paid', 500, 'string'], ['Hanging', 'sending', 300, 'string'], ['Never sent', 'planned', 200, 'string'],
    ]);
    clock.pass(30 * 60_000);
    const restarted = (await service(clock));
    const status = restarted.svc.status();
    expect(status.unresolved).toEqual([{ id: expect.any(String), name: 'Hanging', address: `02${'2'.repeat(64)}`, account: 'acct', sats: 300, title: 'A Show: One', ref: expect.stringMatching(/^[0-9a-f]{64}$/), minutesAgo: 30 }]);
    expect(status.spentSats).toBe(800); // 500 paid + 300 unresolved; the 200 never sent went back
    clock.pass(5 * 24 * 3600_000); // days later: the paid one has aged out, the unresolved one has not
    expect(restarted.svc.status().spentSats).toBe(300);
    clock.c.uptime += 1;
    const again = (await service(clock)); // and across another restart
    const item = again.svc.status().unresolved![0]!;
    expect(item.name).toBe('Hanging');
    // Only the owner's choice releases it.
    again.svc.resolve(item.id, false);
    expect(again.svc.status()).toMatchObject({ spentSats: 0, unresolved: [] });
    expect(() => again.svc.resolve(item.id, false)).toThrow(/already settled/);
  });

  it('a save that fails while paying: the split stays as written down, and shows as unresolved once the boost is over', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    await s.file.add(NWC);
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000 });
    // The disk fills up once the request has gone: the outcome and the final save both fail.
    s.wallet.slow = async () => { s.file.writer = () => 0; };
    const result = await s.svc.confirm((await s.svc.prepareBoost({ sats: 300, value: keysend, meta })).confirmId);
    expect(result.paidSats).toBe(300); // the wallet said paid
    expect(s.svc.status()).toMatchObject({ spentSats: 300, unresolved: [{ name: 'Host', sats: 300 }] });
    expect(JSON.parse(walletJson()).payments.attempts[0].splits[0].status).toBe('sending');
  });

  it('once the disk takes writes again, a boost left unfinished is finished: unsent splits go back, the one being sent stays to settle', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    await s.file.add(NWC);
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000 });
    const two: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [
      { name: 'First', type: 'node', address: `02${'1'.repeat(64)}`, split: 60, fee: false },
      { name: 'Second', type: 'node', address: `02${'2'.repeat(64)}`, split: 40, fee: false },
    ] };
    const disk = (fd: number, bytes: Buffer, off: number) => writeSync(fd, bytes, off, bytes.length - off);
    // The disk fills once the first split has gone: nothing more can be written down.
    s.wallet.slow = async () => { s.file.writer = () => 0; };
    await s.svc.confirm((await s.svc.prepareBoost({ sats: 1000, value: two, meta })).confirmId);
    expect(s.wallet.calls).toHaveLength(1); // the second couldn't be written down first, so it wasn't sent
    expect(s.svc.status()).toMatchObject({ spentSats: 1000, unresolved: [{ name: 'First', sats: 600 }] });
    s.file.writer = disk; // space again
    const status = s.svc.status();
    expect(status).toMatchObject({ spentSats: 600, unresolved: [{ name: 'First', sats: 600 }] });
    const saved = JSON.parse(walletJson()).payments.attempts[0];
    expect(saved.doneAt).not.toBeNull();
    expect(saved.splits.map((x: { status: string }) => x.status)).toEqual(['sending', 'unpaid']);
  });

  it('a short write is finished, not saved half (a disk that writes a little at a time)', async () => {
    const clock = fakeClock();
    const s = (await service(clock));
    let calls = 0;
    s.file.writer = (fd, bytes, off) => { calls++; return writeSync(fd, bytes, off, Math.min(7, bytes.length - off)); };
    s.svc.updateSettings({ enabled: true, maxPaymentSats: 1000, dailyBudgetSats: 700 });
    expect(calls).toBeGreaterThan(10);
    expect(JSON.parse(walletJson()).payments).toMatchObject({ dailyBudgetSats: 700, maxPaymentSats: 1000 });
  });

  it('concurrent requests cannot together go over it', async () => {
    const wallet = new MockWallet();
    const slow = wallet.payKeysend.bind(wallet);
    wallet.payKeysend = async (req, opts) => { await new Promise((r) => setTimeout(r, 30)); return slow(req, opts); };
    const h = await startApi({ wallet, budget: 1000 });
    try {
      await addWallet(h);
      await h.call('POST', '/api/wallet/settings', { enabled: true, maxPaymentSats: 1000 });
      // Ten boosts of 300 prepared (each fits on its own), then all sent at once.
      // (Ten episodes: one boost of an episode is sent at a time.)
      const ids = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await h.call('POST', '/api/boost/prepare', { sats: 300, value: keysend, meta: { ...meta, episodeGuid: `ep-${i}` } })).json.confirmId as string));
      const results = await Promise.all(ids.map((confirmId) => h.call('POST', '/api/boost/confirm', { confirmId })));
      const paid = h.wallet.calls.reduce((a, c) => a + c.amountMsats / 1000, 0);
      expect(paid).toBeLessThanOrEqual(1000);
      expect(results.filter((r) => r.json?.paidSats === 300)).toHaveLength(3);
      expect((await h.call('GET', '/api/wallet')).json.spentSats).toBe(paid);
    } finally { h.close(); }
  });
});

describe('boost by QR code (paid on the phone)', () => {
  const now = Date.UTC(2026, 11, 10, 20);
  const at = Math.floor(now / 1000);
  const block = (recipients: ValueBlock['recipients']): ValueBlock => ({ type: 'lightning', method: 'lnaddress', recipients });
  const shared = block([
    { name: 'Host node', type: 'node', address: HOST, split: 60, fee: false },
    { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 30, fee: false },
    { name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 10, fee: false },
    { name: 'App', type: 'lnaddress', address: 'app@pay.example.com', split: 50, fee: true },
  ]);
  const ALICE = metadataFor('alice@pay.example.com');
  const params = (extra: Record<string, unknown> = {}) => ({ tag: 'payRequest', callback: 'https://pay.example.com/cb/alice', minSendable: 10_000, maxSendable: 100_000_000, metadata: ALICE, ...extra });
  /** A signed invoice for Alice's metadata: `amount` in BOLT 11's units ('1u' is 100 sats). */
  const made = (amount: string, timestamp = at, expiry = 600) => signedInvoice({ amount, timestamp, expiry, descriptionHash: sha256(ALICE) });
  const inv = (amount: string, timestamp = at, expiry = 600) => made(amount, timestamp, expiry).invoice;
  function lnurl(answers: unknown[]) {
    const asked: string[] = [];
    const getJson = vi.fn(async (url: string) => { asked.push(url); return answers.shift(); });
    return { qr: new QrBoosts(getJson, () => now, async () => true), asked, getJson };
  }

  it('pays the Lightning address with the largest split (never a fee), and says who and where', async () => {
    const { qr, asked } = lnurl([params(), { pr: inv('1u') }]);
    const got = await qr.invoice({ sats: 100, value: shared });
    expect(got).toMatchObject({ recipient: 'Alice', address: 'alice@pay.example.com', sats: 100, verifiable: false, expiresInMs: 600_000, showForMs: 600_000 });
    expect(asked).toEqual(['https://pay.example.com/.well-known/lnurlp/alice', 'https://pay.example.com/cb/alice?amount=100000']);
  });

  it('a show with only keysend recipients needs a connected wallet', async () => {
    const { qr, getJson } = lnurl([]);
    const refused = await qr.invoice({ sats: 100, value: keysend }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(QrRefused);
    expect(refused).toMatchObject({ message: 'This show needs a connected wallet', needsWallet: true });
    expect(getJson).not.toHaveBeenCalled();
  });

  it('keeps to the amounts the recipient takes (min and max)', async () => {
    for (const sats of [5, 200_000]) {
      const { qr, asked } = lnurl([params()]);
      await expect(qr.invoice({ sats, value: shared })).rejects.toThrow('This recipient takes 10 to 100,000 sats');
      expect(asked).toHaveLength(1); // no invoice asked for
    }
    const { qr } = lnurl([params(), { pr: inv('100n') }]);
    await expect(qr.invoice({ sats: 10, value: shared })).resolves.toMatchObject({ sats: 10 });
  });

  it('refuses a callback (or a verify address) that is not https', async () => {
    const { qr, asked } = lnurl([params({ callback: 'http://pay.example.com/cb/alice' })]);
    await expect(qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/not https/);
    expect(asked).toHaveLength(1);
    const v = lnurl([params(), { pr: inv('1u'), verify: 'http://pay.example.com/verify/1' }]);
    expect(await v.qr.invoice({ sats: 100, value: shared })).toMatchObject({ verifiable: false });
  });

  it('refuses an invoice whose amount does not match, or that is not for this address’s metadata', async () => {
    await expect(lnurl([params(), { pr: inv('2u') }]).qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/does not match/);
    const other = signedInvoice({ amount: '1u', timestamp: at, expiry: 600, descriptionHash: sha256('[["text/plain","another shop"]]') }).invoice;
    await expect(lnurl([params(), { pr: other }]).qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/description hash/);
    await expect(lnurl([params({ metadata: undefined }), { pr: inv('1u') }]).qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/not a pay request/);
  });

  it('refuses a signed, correctly hashed invoice whose metadata names someone other than the address shown', async () => {
    // The TV would say "Alice (alice@pay.example.com)"; the metadata the invoice is bound to says host@example.com.
    const other = signedInvoice({ amount: '1u', timestamp: at, expiry: 600, descriptionHash: sha256(METADATA) }).invoice;
    const { qr, asked } = lnurl([params({ metadata: METADATA }), { pr: other }]);
    await expect(qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/for someone else/);
    expect(asked).toHaveLength(1); // no invoice even asked for
  });

  it('puts a message only in the invoice comment, cut to what the recipient allows', async () => {
    const a = lnurl([params({ commentAllowed: 5 }), { pr: inv('1u') }]);
    await a.qr.invoice({ sats: 100, value: shared, message: 'Great show!' });
    expect(a.asked[1]).toBe('https://pay.example.com/cb/alice?amount=100000&comment=Great');
    const b = lnurl([params(), { pr: inv('1u') }]);
    await b.qr.invoice({ sats: 100, value: shared, message: 'Great show!' });
    expect(b.asked[1]).not.toContain('comment');
  });

  it('the code is shown for at most ten minutes, never past its invoice; no expiry field is an hour; expired is refused', async () => {
    const long = lnurl([params(), { pr: inv('1u', at, 86_400) }]);
    expect(await long.qr.invoice({ sats: 100, value: shared })).toMatchObject({ expiresAt: now + 86_400_000, expiresInMs: 86_400_000, showForMs: MAX_QR_MS });
    const short = lnurl([params(), { pr: inv('1u', at - 60, 180) }]);
    expect(await short.qr.invoice({ sats: 100, value: shared })).toMatchObject({ expiresInMs: 120_000, showForMs: 120_000 });
    const noField = lnurl([params(), { pr: signedInvoice({ amount: '1u', timestamp: at - 3500, descriptionHash: sha256(ALICE) }).invoice }]);
    expect(await noField.qr.invoice({ sats: 100, value: shared })).toMatchObject({ expiresInMs: 100_000, showForMs: 100_000 });
    const old = lnurl([params(), { pr: inv('1u', at - 700, 600) }]);
    await expect(old.qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/too little time left/);
  });

  it('the code is never shown longer than the invoice’s whole signed life (a PC clock behind thinks it has longer)', async () => {
    // Dated 4 s ahead (the PC a little slow), signed for 60 s: the PC thinks 64 s are left; shown for at most 60.
    const ahead = lnurl([params(), { pr: inv('1u', at + 4, 60) }]);
    expect(await ahead.qr.invoice({ sats: 100, value: shared })).toMatchObject({ expiresInMs: 64_000, showForMs: 60_000 });
    // The reviewer's case: the PC 50 s slow, a 60 s invoice already 40 s old (so dated 10 s ahead
    // here, with 20 s really left): refused, not shown for a minute.
    const old = lnurl([params(), { pr: inv('1u', at + 10, 60) }]);
    await expect(old.qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/dated in the future/);
    // Further ahead: the same.
    const far = lnurl([params(), { pr: inv('1u', at + 120, 600) }]);
    await expect(far.qr.invoice({ sats: 100, value: shared })).rejects.toThrow(/dated in the future/);
  });

  it('an episode block that can’t be used gets no code (never one for the show instead), and nothing is fetched', async () => {
    const h = lnurl([params(), { pr: inv('1u') }]);
    await expect(h.qr.invoice({ sats: 100, value: unusableValue('lnaddress') })).rejects.toThrow(/payment details can’t be used/);
    expect(h.asked).toEqual([]);
  });

  it('says "paid" only with proof: a preimage that hashes to this invoice’s payment hash', async () => {
    const { invoice: pr, preimage } = made('1u');
    const wrong = randomBytes(32).toString('hex');
    const { qr, asked } = lnurl([params(), { pr, verify: 'https://pay.example.com/verify/1' },
      { settled: false, pr }, { settled: true, pr }, { settled: true, pr, preimage: wrong }, { settled: true, pr, preimage }]);
    const got = await qr.invoice({ sats: 100, value: shared });
    expect(got.verifiable).toBe(true);
    expect(await qr.paid(got.id)).toBeNull(); // not settled
    expect(await qr.paid(got.id)).toBeNull(); // settled, but no proof
    expect(await qr.paid(got.id)).toBeNull(); // a preimage for another invoice
    expect(await qr.paid(got.id)).toBe(true);
    expect(await qr.paid('made-up')).toBeNull();
    expect(asked.slice(2)).toEqual(Array(4).fill('https://pay.example.com/verify/1'));
  });

  it('through the API: https only, the whole way, and never touches a wallet or the budget', async () => {
    const fetched: string[] = [];
    const h = await startApi({
      fetched,
      lnurl: {
        'https://pay.example.com/.well-known/lnurlp/alice': params(),
        'https://pay.example.com/cb/alice?amount=100000': { pr: inv('1u', Math.floor(Date.now() / 1000), 600) },
      },
    });
    try {
      const ok = await h.call('POST', '/api/qr/invoice', { sats: 100, value: shared });
      expect(ok.json).toMatchObject({ recipient: 'Alice', address: 'alice@pay.example.com', sats: 100, invoice: expect.stringMatching(/^lnbc1u1/) });
      expect((await h.call('POST', '/api/qr/invoice', { sats: 100, value: keysend })).json).toMatchObject({ error: 'This show needs a connected wallet', needsWallet: true });
      expect((await h.call('GET', '/api/wallet')).json).toMatchObject({ spentSats: 0, configured: false });
      expect(h.opened).toHaveLength(0);
      expect(h.keyring.calls).toEqual([]);
      expect(fetched.every((u) => u.startsWith('https://'))).toBe(true);
    } finally { h.close(); }
  });
  it('no code unless this PC’s clock is set automatically: nothing is asked of the recipient', async () => {
    const h = lnurl([params(), { pr: inv('1u') }]);
    const unset = new QrBoosts(h.getJson, () => now, async () => false);
    await expect(unset.invoice({ sats: 100, value: shared })).rejects.toThrow(CLOCK_NOT_SET);
    expect(h.asked).toEqual([]);
    // With the clock set automatically, the small skew that is left is accepted.
    const synced = new QrBoosts(h.getJson, () => now, async () => true);
    expect(await synced.invoice({ sats: 100, value: shared })).toMatchObject({ address: 'alice@pay.example.com' });
  });

  it('the clock check asks timedatectl afresh for every code ("yes" only; any failure is no), sharing a question already asked', async () => {
    const answers: Array<() => Promise<string>> = [async () => 'yes\n', async () => 'no\n', async () => { throw new Error('timed out'); }, async () => ''];
    const run = vi.fn(() => answers.shift()!());
    const synced = clockSynced(run);
    expect(await synced()).toBe(true);
    expect(await synced()).toBe(false); // seconds later it says "no": believed at once, not a minute later
    expect(await synced()).toBe(false); // it failed (a timeout)
    expect(await synced()).toBe(false); // nothing said
    expect(run).toHaveBeenCalledTimes(4);
    // Requests at the same moment share one question.
    let answer: (v: string) => void = () => undefined;
    const slow = vi.fn(() => new Promise<string>((ok) => { answer = ok; }));
    const shared = clockSynced(slow);
    const both = Promise.all([shared(), shared()]);
    answer('yes');
    expect(await both).toEqual([true, true]);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('a clock that stops being synchronised ten seconds after a "yes": the next code is refused (the reviewer’s slow-PC case)', async () => {
    let state = 'yes';
    const synced = clockSynced(async () => state);
    const h = lnurl([params(), { pr: inv('1u') }]);
    const qr = new QrBoosts(h.getJson, () => now, synced);
    await qr.invoice({ sats: 100, value: shared });
    state = 'no'; // ten seconds later, say
    const late = lnurl([params(), { pr: inv('1u', at - 65, 60) }]);
    await expect(new QrBoosts(late.getJson, () => now + 10_000, synced).invoice({ sats: 100, value: shared })).rejects.toThrow(CLOCK_NOT_SET);
    expect(late.asked).toEqual([]);
  });

  it('through the server: an unsynchronised clock refuses the code with that message', async () => {
    const h = await startApi({ clockSynced: async () => false, lnurl: { 'https://pay.example.com/.well-known/lnurlp/alice': params() } });
    try {
      const got = await h.call('POST', '/api/qr/invoice', { sats: 100, value: shared });
      expect(got.status).toBe(400);
      expect(got.json).toMatchObject({ error: CLOCK_NOT_SET });
    } finally { h.close(); }
  });
});

describe('nothing secret in the page', () => {
  it('the page’s code never imports the server’s payment code or handles a connection string', () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file) || !existsSync(file)) return;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+)'/g)) walk(join(file, '..', spec!));
    };
    walk(join(import.meta.dirname, '../src/main.ts'));
    const files = [...seen];
    expect(files.length).toBeGreaterThan(30);
    expect(files.filter((f) => f.includes('/server/'))).toEqual([]);
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/nostr\+walletconnect|secret-tool|pay_invoice|pay_keysend/);
  });
});
