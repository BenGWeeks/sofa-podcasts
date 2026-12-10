/**
 * The payment API, only the parts unlocked in the build (shared/features.ts): QR_BOOSTS gives
 * /api/qr; WALLET gives /api/wallet and /api/boost. Without WALLET no wallet file, keyring,
 * pairing page or NWC client is ever made.
 * The page can only ask: "boost this episode N sats" or "make me a QR code for N sats". It never
 * sees the wallet's connection string, and never builds or pays an invoice itself. Every wallet
 * payment goes through PaymentService, which checks the switch, the wallet, the largest payment
 * and the 24-hour budget before paying.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClockSynced } from './clock-sync.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WalletStatus } from '../../shared/payments.ts';
import type { Env } from '../env.ts';
import { log } from '../log.ts';
import { fileKeys, keyringKeys, type KeyStore } from './keys.ts';
import { LnurlError, type JsonFetch } from './lnurl.ts';
import { DEFAULT_PAIRING_PORT, lanIPv4, WalletPairing } from './pairing.ts';
import { QrBoosts, QrRefused } from './qr.ts';
import { PaymentRefused, PaymentService } from './service.ts';
import { WalletFile } from './wallet-file.ts';
import type { ClockSources } from './clock.ts';
import type { NwcConnection } from './nwc-uri.ts';
import type { Wallet } from './wallet.ts';

export const MAX_BODY = 64 * 1024;

export interface PaymentFeatures { qrBoosts: boolean; wallet: boolean; /** QR boosts as NIP-57 zaps where possible (ZAPS). */ zaps?: boolean }

export interface PaymentRoutesOptions {
  features: PaymentFeatures;
  env: Env;
  version: string;
  getJson: JsonFetch;
  /** Tests: fakes for the keyring, the wallet, the clock and the LAN address. */
  keyring?: KeyStore;
  newWallet?: (conn: NwcConnection) => Wallet;
  clock?: ClockSources;
  lanAddress?: () => string | null;
  pairingPort?: number;
  /** Tests: whether this PC's clock is set automatically (else timedatectl is asked). */
  clockSynced?: ClockSynced;
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers['content-length']) > MAX_BODY) throw new HttpError(413, 'Too big');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Too big');
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw new HttpError(400, 'Not JSON'); }
}

/** The routes: [method, path], by feature. Anything else is 404 (or not a payment path at all). */
export const QR_ROUTES: ReadonlyArray<readonly [string, string]> = [['POST', '/api/qr/invoice'], ['GET', '/api/qr/paid']];
export const WALLET_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/wallet'], ['DELETE', '/api/wallet'],
  ['POST', '/api/wallet/pairing'], ['DELETE', '/api/wallet/pairing'], ['POST', '/api/wallet/pairing/renew'],
  ['POST', '/api/wallet/settings'],
  ['POST', '/api/boost/prepare'], ['POST', '/api/boost/confirm'], ['POST', '/api/boost/cancel'], ['POST', '/api/boost/resolve'], ['POST', '/api/boost/recent'],
];
export const ZAP_ROUTES: ReadonlyArray<readonly [string, string]> = [['POST', '/api/qr/zap-target']];
const routesFor = (f: PaymentFeatures) => [...(f.qrBoosts ? QR_ROUTES : []), ...(f.qrBoosts && f.zaps ? ZAP_ROUTES : []), ...(f.wallet ? WALLET_ROUTES : [])];

export function paymentRoutes(opts: PaymentRoutesOptions) {
  const zaps = !!(opts.features.qrBoosts && opts.features.zaps);
  const qr = opts.features.qrBoosts ? new QrBoosts(opts.getJson, Date.now, opts.clockSynced, zaps) : null;
  // Not even made without WALLET: no wallet file is read, no keyring asked, no pairing page.
  const wallet = opts.features.wallet ? walletRoutes(opts) : null;
  const prefix = new RegExp(`^/api/(${[...(qr ? ['qr'] : []), ...(wallet ? ['wallet', 'boost'] : [])].join('|') || '(?!)'})(/|$)`);

  async function handle(method: string, path: string, url: URL, req: IncomingMessage): Promise<unknown> {
    if (qr && path === '/api/qr/invoice') return qr.invoice((await readJson(req)) as never);
    if (qr && path === '/api/qr/paid') return { paid: await qr.paid(url.searchParams.get('id')) };
    if (qr && zaps && path === '/api/qr/zap-target') return { target: await qr.zapTarget(((await readJson(req)) as { value?: unknown } | null)?.value) };
    if (wallet) return wallet.handle(method, path, url, req);
    throw new HttpError(404, 'Unknown');
  }

  return {
    /** false: not a payment path (for the features unlocked). */
    async route(req: IncomingMessage, res: ServerResponse, url: URL, send: (res: ServerResponse, status: number, body: unknown) => void): Promise<boolean> {
      if (!prefix.test(url.pathname)) return false;
      try {
        send(res, 200, await handle(req.method ?? 'GET', url.pathname, url, req));
      } catch (e) {
        if (e instanceof HttpError) send(res, e.status, { error: e.message });
        else if (e instanceof QrRefused) send(res, 400, { error: e.message, needsWallet: e.needsWallet });
        else if (e instanceof PaymentRefused || e instanceof LnurlError) send(res, 400, { error: e.message });
        // Anything else: a fixed message (never a wallet's or a library's own text).
        else { log.warn(`${url.pathname} failed:`, e instanceof Error ? e.name : 'error'); send(res, 502, { error: 'That did not work' }); }
      }
      return true;
    },
    /** Methods a payment path takes (for the API's method check); null: not one. */
    methods(path: string): string[] | null {
      const methods = routesFor(opts.features).filter(([, p]) => p === path).map(([m]) => m);
      return methods.length ? methods : null;
    },
    /** Server stopping: close the phone's page. */
    close: () => wallet?.close(),
  };
}

/** The wallet's routes: only made when WALLET is unlocked. The file is opened (locked, then read) before any is answered. */
function walletRoutes(opts: PaymentRoutesOptions) {
  // The folder made first, so the keyring's scope is its real path, as the lock's name is.
  mkdirSync(opts.env.dataDir, { recursive: true, mode: 0o700 });
  const ready = WalletFile.open(join(opts.env.dataDir, 'wallet.json'), {
    // Scoped to this data folder: another copy (a dev server with its own folder) has its own key.
    keyring: opts.keyring ?? keyringKeys(opts.env.dataDir),
    fallback: fileKeys(join(opts.env.dataDir, 'wallet.key')),
    clock: opts.clock,
    newWallet: opts.newWallet,
  }).then((file) => (parts = walletParts(opts, file)));
  let parts: ReturnType<typeof walletParts> | null = null;
  return {
    handle: async (method: string, path: string, url: URL, req: IncomingMessage) => (await ready).handle(method, path, url, req),
    // At once when it is open, so a server started straight after can take the lock.
    close: () => { if (parts) parts.close(); else void ready.then((p) => p.close()); },
  };
}

function walletParts(opts: PaymentRoutesOptions, file: WalletFile) {
  if (file.blocked) log.warn(`payments: ${file.blocked}; nothing will be paid`);
  let forgetTriedAt = 0;
  // A removed wallet's key left from before a restart: try again now.
  if (file.keyStillThere && !file.blocked) { forgetTriedAt = Date.now(); void file.retryForget(); }
  /** A removed wallet's key still there: try again now and then, and say so. */
  const keyProblem = (): string | null => {
    const kind = file.keyStillThere;
    if (!kind) return null;
    if (Date.now() - forgetTriedAt > 30_000) { forgetTriedAt = Date.now(); void file.retryForget(); }
    return kind === 'keyring' ? 'The removed wallet’s key is still in the keyring: the TV keeps trying to delete it' : 'The removed wallet’s key file is still there: the TV keeps trying to delete it';
  };
  const service = new PaymentService({
    state: file.state,
    wallet: file.info,
    defaultDailyBudget: opts.env.dailyBudgetSats,
    getJson: opts.getJson,
    appVersion: opts.version,
    now: () => file.clock.now(),
    wallNow: Date.now,
    blocked: () => file.blocked,
    unlocked: true, // only made when payments are unlocked (server/api.ts)
  });
  const pairing = new WalletPairing({
    port: () => opts.pairingPort ?? opts.env.walletPairingPort ?? DEFAULT_PAIRING_PORT,
    address: opts.lanAddress ?? (() => lanIPv4()),
    add: (uri, stillWanted) => file.add(uri, stillWanted),
    onAdded: () => service.invalidate(),
    onClosed: () => undefined,
    log: (line) => log.info(line),
  });
  const status = (): WalletStatus => ({ ...service.status(), pairing: pairing.isOpen, problem: file.blocked ?? keyProblem() });

  async function handle(method: string, path: string, url: URL, req: IncomingMessage): Promise<unknown> {
    // Blocked by another server that may have stopped since: try again, reading the file afresh.
    if (file.lockedOut && await file.retryLock()) {
      service.invalidate();
      log.info('payments: the other server has stopped; this one now keeps the wallet');
    }
    switch (`${method} ${path}`) {
      case 'GET /api/wallet': return status();
      case 'DELETE /api/wallet': {
        pairing.close('left');
        service.invalidate();
        const { keyDeleted } = await file.remove();
        service.invalidate();
        log.info(`payments: wallet removed${keyDeleted ? '' : ' (its key could not be deleted yet)'}`);
        return status();
      }
      case 'POST /api/wallet/pairing': {
        if (file.blocked) throw new PaymentRefused(file.blocked);
        if (file.info().label) throw new PaymentRefused('The TV already has a wallet. Remove it first.');
        return pairing.open();
      }
      case 'POST /api/wallet/pairing/renew': {
        // Only the session this screen shows: `pairing` says whether it is still open.
        const session = ((await readJson(req)) as { session?: unknown } | null)?.session;
        const open = pairing.renew(session);
        return { ...status(), pairing: open };
      }
      case 'DELETE /api/wallet/pairing': pairing.close('left', url.searchParams.get('session') ?? ''); return status();
      case 'POST /api/boost/resolve': {
        const body = (await readJson(req)) as { id?: unknown; wentThrough?: unknown } | null;
        service.resolve(body?.id, body?.wentThrough);
        return status();
      }
      case 'POST /api/wallet/settings': service.updateSettings((await readJson(req)) as never); return status();
      case 'POST /api/boost/prepare': return service.prepareBoost((await readJson(req)) as never);
      case 'POST /api/boost/confirm': return service.confirm(((await readJson(req)) as { confirmId?: unknown } | null)?.confirmId);
      case 'POST /api/boost/recent': return service.recent(((await readJson(req)) as { meta?: unknown } | null)?.meta);
      case 'POST /api/boost/cancel': service.cancel(((await readJson(req)) as { confirmId?: unknown } | null)?.confirmId); return { ok: true };
      default: throw new HttpError(404, 'Unknown');
    }
  }

  return { handle, close: () => { pairing.close('quit'); file.close(); } };
}
