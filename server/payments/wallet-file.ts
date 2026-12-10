/**
 * The server's payment file, `wallet.json` in its data folder (0600): the wallet's connection
 * string, encrypted (server/payments/keys.ts), its short label, the payment settings and the
 * last 24 hours' payments with the payment clock's mark. Written whole and atomically, and
 * before a payment is made.
 *
 * The connection string can spend from the wallet. It is decrypted only to pay, and only the
 * NWC client gets it: it is never returned from here, logged or sent to the page.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PaymentClock, systemClock, type ClockMark, type ClockSources } from './clock.ts';
import { seal, unseal, type KeyStore } from './keys.ts';
import { NwcUriError, parseNwcUri, walletLabel, type NwcConnection } from './nwc-uri.ts';
import { NwcWallet } from './nwc-wallet.ts';
import { sanitise, type PaymentState, type StateStore } from './state.ts';
import type { WalletInfo } from './service.ts';
import type { Wallet } from './wallet.ts';

interface SavedWallet { label: string; keptIn: 'keyring' | 'file'; sealed: string }
interface FileData { version: 1; wallet: SavedWallet | null; payments: PaymentState; clock: ClockMark | null }

export type AddResult = { ok: true; label: string } | { ok: false; message: string };

export interface WalletFileOptions {
  /** Tried first; `fallback` when it can't keep the key. */
  keyring: KeyStore;
  fallback: KeyStore;
  clock?: ClockSources;
  /** Tests: a fake wallet that reaches no network. */
  newWallet?: (conn: NwcConnection) => Wallet;
}

/** Only what the client needs, so nothing else from the pasted string is kept. */
const canonical = (c: NwcConnection) => `nostr+walletconnect://${c.walletPubkey}?${c.relays.map((r) => `relay=${encodeURIComponent(r)}`).join('&')}&secret=${c.secret}`;

function parseFile(raw: unknown): FileData {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (r.version !== 1) throw new Error('Unknown version');
  const w = r.wallet as Record<string, unknown> | null;
  const wallet = w && typeof w.label === 'string' && w.label.length <= 64 && (w.keptIn === 'keyring' || w.keptIn === 'file') && typeof w.sealed === 'string' && w.sealed.length <= 8192
    ? { label: w.label, keptIn: w.keptIn as SavedWallet['keptIn'], sealed: w.sealed } : null;
  const c = r.clock as Record<string, unknown> | null;
  const clock = c && typeof c.boot === 'string' && Number.isFinite(c.uptime) && Number.isFinite(c.at) ? { boot: c.boot, uptime: c.uptime as number, at: c.at as number } : null;
  return { version: 1, wallet, payments: sanitise(r.payments), clock };
}

export class WalletFile {
  #path: string;
  #opts: WalletFileOptions;
  #data: FileData = { version: 1, wallet: null, payments: sanitise(null), clock: null };
  /** The file is there but could not be read: nothing is paid, added or overwritten. */
  readonly loadError: string | null = null;
  readonly clock: PaymentClock;

  constructor(path: string, opts: WalletFileOptions) {
    this.#path = path;
    this.#opts = opts;
    if (existsSync(path)) {
      try { this.#data = parseFile(JSON.parse(readFileSync(path, 'utf8'))); } catch { this.loadError = 'The saved wallet settings could not be read'; }
    }
    this.clock = new PaymentClock(this.#data.clock, opts.clock ?? systemClock);
  }

  /** The payment settings and spending, saved on every change. */
  readonly state: StateStore = {
    get: () => structuredClone(this.#data.payments),
    update: (change) => {
      if (this.loadError) throw new Error(this.loadError);
      const next = structuredClone(this.#data.payments);
      change(next);
      this.#save({ ...this.#data, payments: sanitise(next) });
      return structuredClone(this.#data.payments);
    },
  };

  info = (): WalletInfo => {
    const saved = this.#data.wallet;
    return { label: saved?.label ?? null, keptIn: saved?.keptIn ?? null, open: () => this.#open() };
  };

  async #open(): Promise<Wallet> {
    const saved = this.#data.wallet;
    if (!saved) throw new Error('No wallet is connected');
    const key = await (saved.keptIn === 'keyring' ? this.#opts.keyring : this.#opts.fallback).get().catch(() => null);
    let conn: NwcConnection;
    try { conn = parseNwcUri(unseal(key!, saved.sealed)); } catch { throw new Error('The wallet could not be unlocked. Remove it and add it again.'); }
    return (this.#opts.newWallet ?? ((c) => new NwcWallet(c)))(conn);
  }

  #adding = false;

  /** Check, encrypt and save a connection string from the pairing page. One wallet at a time. */
  async add(uri: string): Promise<AddResult> {
    // One at a time: a second key made meanwhile would replace the first one's in the keyring.
    if (this.#adding) return { ok: false, message: 'The TV is already adding a wallet' };
    this.#adding = true;
    try { return await this.#add(uri); } finally { this.#adding = false; }
  }

  async #add(uri: string): Promise<AddResult> {
    if (this.loadError) return { ok: false, message: this.loadError };
    if (this.#data.wallet) return { ok: false, message: 'The TV already has a wallet. Remove it first.' };
    let conn: NwcConnection;
    try { conn = parseNwcUri(uri); } catch (e) { return { ok: false, message: e instanceof NwcUriError ? e.message : 'That is not a wallet connection' }; }
    let store = this.#opts.keyring, key: Buffer;
    try { key = await store.create(); } catch {
      store = this.#opts.fallback;
      try { key = await store.create(); } catch { return { ok: false, message: 'The TV could not save the wallet' }; }
    }
    const label = walletLabel(conn);
    try {
      this.#save({ ...this.#data, wallet: { label, keptIn: store.kind, sealed: seal(key, canonical(conn)) } });
    } catch { return { ok: false, message: 'The TV could not save the wallet' }; }
    return { ok: true, label };
  }

  /** Delete the wallet at once, and its key; payments switch off. The rest of the settings stay. */
  async remove(): Promise<void> {
    if (this.loadError) throw new Error(this.loadError);
    const saved = this.#data.wallet;
    this.#save({ ...this.#data, wallet: null, payments: { ...this.#data.payments, paymentsEnabled: false } });
    if (saved) await (saved.keptIn === 'keyring' ? this.#opts.keyring : this.#opts.fallback).forget();
  }

  /** Atomic, owner-only: a temporary file (0600) renamed over the old one. */
  #save(data: FileData): void {
    const next: FileData = { ...data, clock: this.clock.mark() };
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    const tmp = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#path);
    this.#data = next;
  }
}
