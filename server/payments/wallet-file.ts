/**
 * The server's payment file, `wallet.json` in its data folder (0600): the wallet's connection
 * string, encrypted (server/payments/keys.ts), its short label, the payment settings and the
 * payments that still count against the budget, with the payment clock's mark. It is written
 * whole, synced to disk and renamed into place (the folder synced too) before a payment is sent.
 *
 * One writer at a time, held by the kernel: the writer binds a Unix socket named after the data
 * folder (in Linux's abstract namespace) for as long as it is open. The kernel lets only one
 * socket have that name and frees it the moment the process dies, so there is no lock file to
 * go stale, no process id to check or reuse, and no moment when two can both think they own it.
 * Another server (a dev server, say), or a second WalletFile in this process, reads the status
 * but adds, removes and pays nothing; it tries the lock again when asked (`retryLock`), and if it
 * gets it, reads the file afresh before doing anything.
 *
 * The connection string can spend from the wallet. It is decrypted only to pay, and only the
 * NWC client gets it: it is never returned from here, logged or sent to the page.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import { PaymentClock, systemClock, type ClockMark, type ClockSources } from './clock.ts';
import { seal, unseal, type KeyStore } from './keys.ts';
import { NwcUriError, parseNwcUri, walletLabel, type NwcConnection } from './nwc-uri.ts';
import { NwcWallet } from './nwc-wallet.ts';
import { recoverAttempts } from './budget.ts';
import { DEFAULT_STATE, parseState, type StateStore } from './state.ts';
import type { PaymentState } from './state.ts';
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
const exactKeys = (o: unknown, keys: string[]): o is Record<string, unknown> =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => k in o);

/**
 * The file exactly as this version writes it, or an error: anything unknown or malformed stops
 * payments (fail closed) rather than being dropped. No earlier file format was ever deployed
 * (payments were always locked off), so there is nothing to migrate.
 */
function parseFile(raw: unknown): FileData {
  if (!exactKeys(raw, ['version', 'wallet', 'forgetKey', 'payments', 'clock']) || raw.version !== 1) throw new Error('Unknown file');
  const w = raw.wallet;
  if (w !== null && !(exactKeys(w, ['label', 'keptIn', 'sealed']) && typeof w.label === 'string' && w.label.length <= 64 && keptIn(w.keptIn) && typeof w.sealed === 'string' && w.sealed.length <= 8192)) throw new Error('Unknown wallet');
  if (raw.forgetKey !== null && !keptIn(raw.forgetKey)) throw new Error('Unknown key note');
  const c = raw.clock;
  if (c !== null && !(exactKeys(c, ['boot', 'uptime', 'at']) && typeof c.boot === 'string' && Number.isFinite(c.uptime) && Number.isFinite(c.at))) throw new Error('Unknown clock');
  return {
    version: 1,
    wallet: w as SavedWallet | null,
    forgetKey: raw.forgetKey as KeptIn | null,
    payments: parseState(raw.payments),
    clock: c as ClockMark | null,
  };
}

/** The kernel-held lock's name for a data folder (abstract Unix socket: no file, freed on exit). */
export function walletLockName(dir: string): string {
  return `\0sofa-podcasts-wallet-${createHash('sha256').update(realpathSync(dir)).digest('hex').slice(0, 48)}`;
}

/** Locks this process holds, so a second WalletFile here is refused at once. */
const held = new Set<string>();

interface Lock { name: string; server: Server }

async function takeLock(dir: string): Promise<Lock | string> {
  const name = walletLockName(dir);
  if (held.has(name)) return 'This wallet is already open in this server, so this copy won’t pay';
  held.add(name);
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(name, () => ok()); });
    server.unref();
    return { name, server };
  } catch (e) {
    held.delete(name);
    return (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'Another Sofa Podcasts server is using this wallet, so this one won’t pay' : 'The payment folder could not be locked';
  }
}

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class WalletFile {
  #path: string;
  #opts: WalletFileOptions;
  #data: FileData = { version: 1, wallet: null, forgetKey: null, payments: structuredClone(DEFAULT_STATE), clock: null };
  #generation = 0;
  /** Add and remove, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  #lock: Lock | null;
  #lockProblem: string | null;
  #readProblem: string | null = null;
  #closed = false;
  #lastTry = 0;
  clock: PaymentClock;

  /** Open the payment file: take the lock first, then read. */
  static async open(path: string, opts: WalletFileOptions): Promise<WalletFile> {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return new WalletFile(path, opts, await takeLock(dirname(path)));
  }

  /** Use WalletFile.open. */
  constructor(path: string, opts: WalletFileOptions, lock: Lock | string) {
    this.#path = path;
    this.#opts = opts;
    this.#lock = typeof lock === 'string' ? null : lock;
    this.#lockProblem = typeof lock === 'string' ? lock : null;
    this.#read();
    this.clock = new PaymentClock(this.#data.clock, opts.clock ?? systemClock);
    this.#recover();
  }

  /** Read the file (as it is now); a file it can't read blocks everything. */
  #read(): void {
    this.#readProblem = null;
    this.#data = { version: 1, wallet: null, forgetKey: null, payments: structuredClone(DEFAULT_STATE), clock: null };
    if (!existsSync(this.#path)) return;
    try { this.#data = parseFile(JSON.parse(readFileSync(this.#path, 'utf8'))); } catch { this.#readProblem = 'The saved wallet settings could not be read'; }
  }

  /**
   * Boosts that were being paid when the server stopped: splits never sent go back, splits that
   * may have been sent are unresolved (by recipient) until the owner says, paid ones stay paid.
   */
  #recover(): void {
    if (this.blocked) return;
    const payments = structuredClone(this.#data.payments);
    if (recoverAttempts(payments, this.clock.now())) this.#save({ ...this.#data, payments });
  }

  /**
   * Blocked by another writer: try the lock again (at most every two seconds). Got it: read the
   * file afresh (the other writer may have changed it) and recover, as at start. True when this
   * copy may now write.
   */
  async retryLock(): Promise<boolean> {
    if (!this.#lockProblem || this.#closed) return !this.blocked;
    const now = Date.now();
    if (now - this.#lastTry < 2000) return false;
    this.#lastTry = now;
    const lock = await takeLock(dirname(this.#path));
    if (typeof lock === 'string' || this.#closed) { if (typeof lock !== 'string') { lock.server.close(); held.delete(lock.name); } return false; }
    this.#lock = lock;
    this.#lockProblem = null;
    this.#read();
    this.clock = new PaymentClock(this.#data.clock, this.#opts.clock ?? systemClock);
    this.#generation++;
    this.#recover();
    return !this.blocked;
  }

  /** Why nothing may change or be paid (an unreadable file, another writer, closed); null when fine. */
  get blocked(): string | null { return this.#readProblem ?? this.#lockProblem ?? (this.#closed ? 'The wallet file was closed' : null); }

  /** Blocked only because another writer has the lock (retryLock may help). */
  get lockedOut(): boolean { return !!this.#lockProblem && !this.#closed; }

  /** Let go of the lock (the server stopping; tests). Nothing more is written. */
  close(): void {
    this.#closed = true;
    if (!this.#lock) return;
    this.#lock.server.close();
    held.delete(this.#lock.name);
    this.#lock = null;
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
      this.#save({ ...this.#data, payments: parseState(next) });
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

  /** Tests: a disk that writes a little at a time. */
  #write: (fd: number, bytes: Buffer, off: number) => number = (fd, bytes, off) => writeSync(fd, bytes, off, bytes.length - off);
  set writer(w: (fd: number, bytes: Buffer, off: number) => number) { this.#write = w; }

  /** Atomic, owner-only and on disk: a temporary file (0600), synced, renamed over the old one, the folder synced. */
  #save(data: FileData): void {
    if (this.blocked) throw new Error(this.blocked);
    const next: FileData = { ...data, clock: this.clock.mark() };
    const tmp = `${this.#path}.${process.pid}.tmp`;
    const bytes = Buffer.from(`${JSON.stringify(next)}\n`);
    const fd = openSync(tmp, 'w', 0o600);
    try {
      // writeSync may write less than asked (a full disk, say): write until all of it is there.
      for (let off = 0; off < bytes.length;) {
        const n = this.#write(fd, bytes, off);
        if (n <= 0) throw new Error('The wallet file could not be written');
        off += n;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, this.#path);
    syncDir(dirname(this.#path));
    this.#data = next;
  }
}
