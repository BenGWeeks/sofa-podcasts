/**
 * The server's payment file, `wallet.json` in its data folder (0600): the wallet's connection
 * string, encrypted (server/payments/keys.ts), its short label, the payment settings and the
 * payments that still count against the budget, with the payment clock's mark. It is written
 * whole, synced to disk and renamed into place (the folder synced too) before a payment is sent.
 *
 * One server at a time: `wallet.lock` names the process that owns the folder. Another one (a
 * second server, a dev server) can read the status but adds, removes and pays nothing.
 *
 * The connection string can spend from the wallet. It is decrypted only to pay, and only the
 * NWC client gets it: it is never returned from here, logged or sent to the page.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PaymentClock, systemClock, type ClockMark, type ClockSources } from './clock.ts';
import { seal, unseal, type KeyStore } from './keys.ts';
import { NwcUriError, parseNwcUri, walletLabel, type NwcConnection } from './nwc-uri.ts';
import { NwcWallet } from './nwc-wallet.ts';
import { sanitise, type PaymentState, type StateStore } from './state.ts';
import { WalletUnavailable, type WalletInfo } from './service.ts';
import type { Wallet } from './wallet.ts';

type KeptIn = 'keyring' | 'file';
interface SavedWallet { label: string; keptIn: KeptIn; sealed: string }
interface FileData {
  version: 1;
  wallet: SavedWallet | null;
  /** A removed wallet's key that could not be deleted yet: tried again until it is gone. */
  forgetKey: KeptIn | null;
  payments: PaymentState;
  clock: ClockMark | null;
}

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
const keptIn = (v: unknown): v is KeptIn => v === 'keyring' || v === 'file';

function parseFile(raw: unknown): FileData {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (r.version !== 1) throw new Error('Unknown version');
  const w = r.wallet as Record<string, unknown> | null;
  const wallet = w && typeof w.label === 'string' && w.label.length <= 64 && keptIn(w.keptIn) && typeof w.sealed === 'string' && w.sealed.length <= 8192
    ? { label: w.label, keptIn: w.keptIn, sealed: w.sealed } : null;
  const c = r.clock as Record<string, unknown> | null;
  const clock = c && typeof c.boot === 'string' && Number.isFinite(c.uptime) && Number.isFinite(c.at) ? { boot: c.boot, uptime: c.uptime as number, at: c.at as number } : null;
  return { version: 1, wallet, forgetKey: keptIn(r.forgetKey) ? r.forgetKey : null, payments: sanitise(r.payments), clock };
}

const releasing = new Set<string>();

/** Take `wallet.lock` for this process, or say who has it. */
function takeLock(path: string): string | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      if (!releasing.has(path)) {
        releasing.add(path);
        process.once('exit', () => { try { if (readFileSync(path, 'utf8') === String(process.pid)) rmSync(path); } catch { /* gone */ } });
      }
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return 'The payment folder could not be locked';
    }
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (pid === process.pid) return null;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
    if (Number.isInteger(pid) && pid > 0 && alive) return `Another Sofa Podcasts server (process ${pid}) is using this wallet, so this one won't pay`;
    rmSync(path, { force: true }); // left by a server that stopped
  }
  return 'The payment folder could not be locked';
}

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class WalletFile {
  #path: string;
  #opts: WalletFileOptions;
  #data: FileData = { version: 1, wallet: null, forgetKey: null, payments: sanitise(null), clock: null };
  #generation = 0;
  /** Add and remove, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Why nothing may change or be paid (an unreadable file, another server); null when fine. */
  readonly blocked: string | null = null;
  readonly clock: PaymentClock;

  constructor(path: string, opts: WalletFileOptions) {
    this.#path = path;
    this.#opts = opts;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const lock = takeLock(join(dirname(path), 'wallet.lock'));
    if (existsSync(path)) {
      try { this.#data = parseFile(JSON.parse(readFileSync(path, 'utf8'))); } catch { this.blocked = 'The saved wallet settings could not be read'; }
    }
    this.blocked ??= lock;
    this.clock = new PaymentClock(this.#data.clock, opts.clock ?? systemClock);
    // Payments that were being made when the server stopped may have gone: they count from now.
    if (!this.blocked && this.#data.payments.spends.some((s) => s.doneAt === null)) {
      const now = this.clock.now();
      this.#save({ ...this.#data, payments: { ...this.#data.payments, spends: this.#data.payments.spends.map((s) => ({ ...s, doneAt: s.doneAt ?? now })) } });
    }
  }

  get generation(): number { return this.#generation; }

  /** A removed wallet's key that is still there (tried again by `retryForget`). */
  get keyStillThere(): KeptIn | null { return this.#data.forgetKey; }

  /** The payment settings and spending, saved on every change. */
  readonly state: StateStore = {
    get: () => structuredClone(this.#data.payments),
    update: (change) => {
      if (this.blocked) throw new Error(this.blocked);
      const next = structuredClone(this.#data.payments);
      change(next);
      this.#save({ ...this.#data, payments: sanitise(next) });
      return structuredClone(this.#data.payments);
    },
  };

  info = (): WalletInfo => {
    const saved = this.#data.wallet;
    return { label: saved?.label ?? null, keptIn: saved?.keptIn ?? null, generation: this.#generation, open: () => this.#open() };
  };

  #store(kind: KeptIn): KeyStore { return kind === 'keyring' ? this.#opts.keyring : this.#opts.fallback; }

  async #open(): Promise<Wallet> {
    const saved = this.#data.wallet;
    if (this.blocked) throw new WalletUnavailable(this.blocked);
    if (!saved) throw new WalletUnavailable('No wallet is connected');
    const key = await this.#store(saved.keptIn).get().catch(() => null);
    let conn: NwcConnection;
    try { conn = parseNwcUri(unseal(key!, saved.sealed)); } catch { throw new WalletUnavailable('The wallet could not be unlocked. Remove it and add it again.'); }
    try { return (this.#opts.newWallet ?? ((c) => new NwcWallet(c)))(conn); } catch { throw new WalletUnavailable('The wallet could not be opened'); }
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Check, encrypt and save a connection string from the pairing page. One wallet at a time.
   * `stillWanted` is asked right before saving: if the pairing was closed meanwhile, nothing is
   * saved and the new key is deleted.
   */
  add(uri: string, stillWanted: () => boolean = () => true): Promise<AddResult> {
    return this.#serial(async () => {
      if (this.blocked) return { ok: false, message: this.blocked };
      if (this.#data.wallet) return { ok: false, message: 'The TV already has a wallet. Remove it first.' };
      let conn: NwcConnection;
      try { conn = parseNwcUri(uri); } catch (e) { return { ok: false, message: e instanceof NwcUriError ? e.message : 'That is not a wallet connection' }; }
      let store = this.#opts.keyring, key: Buffer;
      try { key = await store.create(); } catch {
        store = this.#opts.fallback;
        try { key = await store.create(); } catch { return { ok: false, message: 'The TV could not save the wallet' }; }
      }
      if (!stillWanted()) {
        await store.forget().catch(() => this.#markForget(store.kind));
        return { ok: false, message: 'Adding the wallet was cancelled on the TV' };
      }
      const label = walletLabel(conn);
      // A new key replaces a removed wallet's old one in the same place.
      const forgetKey = this.#data.forgetKey === store.kind ? null : this.#data.forgetKey;
      try {
        this.#save({ ...this.#data, forgetKey, wallet: { label, keptIn: store.kind, sealed: seal(key, canonical(conn)) } });
      } catch { return { ok: false, message: 'The TV could not save the wallet' }; }
      this.#generation++;
      return { ok: true, label };
    });
  }

  /**
   * Delete the wallet at once, and switch payments off; then its key. If the key can't be deleted
   * now, that is saved and tried again (`retryForget`); the result says so.
   */
  remove(): Promise<{ keyDeleted: boolean }> {
    return this.#serial(async () => {
      if (this.blocked) throw new Error(this.blocked);
      const saved = this.#data.wallet;
      this.#generation++;
      this.#save({ ...this.#data, wallet: null, forgetKey: saved?.keptIn ?? this.#data.forgetKey, payments: { ...this.#data.payments, paymentsEnabled: false } });
      return { keyDeleted: await this.#forgetNow() };
    });
  }

  /** Try again to delete a removed wallet's key. */
  retryForget(): Promise<boolean> {
    return this.#serial(() => this.#forgetNow());
  }

  async #forgetNow(): Promise<boolean> {
    const kind = this.#data.forgetKey;
    if (!kind) return true;
    try { await this.#store(kind).forget(); } catch { return false; }
    if (!this.blocked && this.#data.forgetKey === kind) this.#save({ ...this.#data, forgetKey: null });
    return true;
  }

  #markForget(kind: KeptIn): void {
    if (!this.blocked) this.#save({ ...this.#data, forgetKey: kind });
  }

  /** Atomic, owner-only and on disk: a temporary file (0600), synced, renamed over the old one, the folder synced. */
  #save(data: FileData): void {
    if (this.blocked) throw new Error(this.blocked);
    const next: FileData = { ...data, clock: this.clock.mark() };
    const tmp = `${this.#path}.${process.pid}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try { writeSync(fd, `${JSON.stringify(next)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.#path);
    syncDir(dirname(this.#path));
    this.#data = next;
  }
}
