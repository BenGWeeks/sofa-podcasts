/**
 * The payment API, only there when payments are unlocked in the build (shared/features.ts).
 * The page can only ask: "boost this episode N sats", "stream to this show", "make me a QR
 * code for N sats". It never sees the wallet's connection string, and never builds or pays an
 * invoice itself. Every wallet payment goes through PaymentService, which checks the switch,
 * the per-show opt-in, the largest payment and the 24-hour budget before paying.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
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

export interface PaymentRoutesOptions {
  env: Env;
  version: string;
  getJson: JsonFetch;
  /** Tests: fakes for the keyring, the wallet, the clock and the LAN address. */
  keyring?: KeyStore;
  newWallet?: (conn: NwcConnection) => Wallet;
  clock?: ClockSources;
  lanAddress?: () => string | null;
  pairingPort?: number;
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

/** The routes: [method, path]. Anything else under /api/wallet, /api/boost, /api/stream or /api/qr is 404. */
export const PAYMENT_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/api/wallet'], ['DELETE', '/api/wallet'],
  ['POST', '/api/wallet/pairing'], ['DELETE', '/api/wallet/pairing'],
  ['POST', '/api/wallet/settings'], ['POST', '/api/wallet/streaming'],
  ['POST', '/api/boost/prepare'], ['POST', '/api/boost/confirm'], ['POST', '/api/boost/cancel'],
  ['POST', '/api/stream'],
  ['POST', '/api/qr/invoice'], ['GET', '/api/qr/paid'],
];

export function paymentRoutes(opts: PaymentRoutesOptions) {
  const file = new WalletFile(join(opts.env.dataDir, 'wallet.json'), {
    keyring: opts.keyring ?? keyringKeys(),
    fallback: fileKeys(join(opts.env.dataDir, 'wallet.key')),
    clock: opts.clock,
    newWallet: opts.newWallet,
  });
  if (file.loadError) log.warn(`payments: ${file.loadError}; nothing will be paid until wallet.json is removed`);
  const service = new PaymentService({
    state: file.state,
    wallet: file.info,
    defaultDailyBudget: opts.env.dailyBudgetSats,
    getJson: opts.getJson,
    appVersion: opts.version,
    now: () => file.clock.now(),
    unlocked: true, // only made when payments are unlocked (server/api.ts)
  });
  const qr = new QrBoosts(opts.getJson);
  const pairing = new WalletPairing({
    port: () => opts.pairingPort ?? opts.env.walletPairingPort ?? DEFAULT_PAIRING_PORT,
    address: opts.lanAddress ?? (() => lanIPv4()),
    add: (uri) => file.add(uri),
    onAdded: () => undefined,
    onClosed: () => undefined,
    log: (line) => log.info(line),
  });
  const status = (): WalletStatus => ({ ...service.status(), pairing: pairing.isOpen, problem: file.loadError });

  async function handle(method: string, path: string, url: URL, req: IncomingMessage): Promise<unknown> {
    switch (`${method} ${path}`) {
      case 'GET /api/wallet': return status();
      case 'DELETE /api/wallet':
        pairing.close('left');
        await file.remove();
        log.info('payments: wallet removed');
        return status();
      case 'POST /api/wallet/pairing': {
        if (file.loadError) throw new PaymentRefused(file.loadError);
        if (file.info().label) throw new PaymentRefused('The TV already has a wallet. Remove it first.');
        return pairing.open();
      }
      case 'DELETE /api/wallet/pairing': pairing.close('left'); return status();
      case 'POST /api/wallet/settings': return { ...service.updateSettings((await readJson(req)) as never ?? {}), pairing: pairing.isOpen };
      case 'POST /api/wallet/streaming': {
        const body = (await readJson(req)) as { showKey?: unknown; on?: unknown } | null;
        return { ...service.setStreaming(body?.showKey as string, body?.on === true), pairing: pairing.isOpen };
      }
      case 'POST /api/boost/prepare': return service.prepareBoost((await readJson(req)) as never);
      case 'POST /api/boost/confirm': return service.confirm(((await readJson(req)) as { confirmId?: unknown } | null)?.confirmId);
      case 'POST /api/boost/cancel': service.cancel(((await readJson(req)) as { confirmId?: unknown } | null)?.confirmId); return { ok: true };
      case 'POST /api/stream': return service.stream((await readJson(req)) as never);
      case 'POST /api/qr/invoice': return qr.invoice((await readJson(req)) as never);
      case 'GET /api/qr/paid': return { paid: await qr.paid(url.searchParams.get('id')) };
      default: throw new HttpError(404, 'Unknown');
    }
  }

  return {
    /** false: not a payment path. */
    async route(req: IncomingMessage, res: ServerResponse, url: URL, send: (res: ServerResponse, status: number, body: unknown) => void): Promise<boolean> {
      if (!/^\/api\/(wallet|boost|stream|qr)(\/|$)/.test(url.pathname)) return false;
      try {
        send(res, 200, await handle(req.method ?? 'GET', url.pathname, url, req));
      } catch (e) {
        if (e instanceof HttpError) send(res, e.status, { error: e.message });
        else if (e instanceof QrRefused) send(res, 400, { error: e.message, needsWallet: e.needsWallet });
        else if (e instanceof PaymentRefused || e instanceof LnurlError) send(res, 400, { error: e.message });
        else { log.warn(`${url.pathname} failed:`, e); send(res, 502, { error: 'That did not work' }); }
      }
      return true;
    },
    /** Server stopping: close the phone's page. */
    close: () => pairing.close('quit'),
  };
}

/** Methods a payment path takes (for the API's method check). */
export function paymentMethod(path: string): string[] | null {
  const methods = PAYMENT_ROUTES.filter(([, p]) => p === path).map(([m]) => m);
  return methods.length ? methods : null;
}
