/**
 * The key that encrypts the wallet's connection string at rest (AES-256-GCM). It is kept in the
 * desktop keyring when there is one (the Secret Service over the session D-Bus, through
 * `secret-tool`: GNOME Keyring or KWallet), otherwise in a file only this account can read.
 * Removing the wallet removes its key too.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

export interface KeyStore {
  readonly kind: 'keyring' | 'file';
  /** null: there is no key (or the store can't be reached). */
  get(): Promise<Buffer | null>;
  /** A new key, saved (replacing any old one). Throws if it could not be saved. */
  create(): Promise<Buffer>;
  /** Delete the key. Throws unless it is certainly gone. */
  forget(): Promise<void>;
}

/**
 * The keyring item's attributes: scoped to one data folder (by its real path, as the wallet
 * file's lock is), so two copies never share (or delete) a key.
 */
const attributes = (dataDir: string) => ['application', 'sofa-podcasts', 'purpose', 'wallet-key', 'instance', createHash('sha256').update(realpathSync(dataDir)).digest('hex').slice(0, 32)];
const KEY = /^[A-Za-z0-9+/]{43}=$/;

export interface ToolResult {
  /** The exit code; null when it never ran (not installed), or was killed (timed out). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}
export type ToolRunner = (args: string[], input?: string) => Promise<ToolResult>;

const runSecretTool: ToolRunner = (args, input) => new Promise((resolve) => {
  const child = execFile('secret-tool', args, { timeout: 15_000, maxBuffer: 4096 }, (error, stdout, stderr) => {
    const e = error as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null;
    // A spawn error (no secret-tool) has a string code; a timeout kills it: neither is an answer.
    const exitCode = !e ? 0 : typeof e.code === 'number' && !e.killed ? e.code : null;
    resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
  child.stdin?.end(input ?? '');
});

/**
 * The key, or 'absent' only when the keyring positively says it has none (secret-tool ran,
 * exited 1 and said nothing). A missing secret-tool, a timeout, a message on stderr or an item
 * that isn't a key throw: then nothing is known.
 */
async function lookup(tool: ToolRunner, ATTRIBUTES: string[]): Promise<Buffer | 'absent'> {
  const r = await tool(['lookup', ...ATTRIBUTES]);
  if (r.exitCode === 1 && !r.stderr.trim() && !r.stdout.trim()) return 'absent';
  const out = r.stdout.trim();
  if (r.exitCode === 0 && KEY.test(out)) return Buffer.from(out, 'base64');
  throw new Error('The keyring did not answer');
}

/** The desktop keyring, as the account running the server reaches it, for the data folder `dataDir` (which must exist). `tool`: tests only. */
export function keyringKeys(dataDir: string, tool: ToolRunner = runSecretTool): KeyStore {
  const ATTRIBUTES = attributes(dataDir);
  return {
    kind: 'keyring',
    async get() {
      try { const got = await lookup(tool, ATTRIBUTES); return got === 'absent' ? null : got; } catch { return null; }
    },
    async create() {
      if (tool === runSecretTool && !process.env.DBUS_SESSION_BUS_ADDRESS) throw new Error('No desktop session to find a keyring in');
      const key = randomBytes(32);
      const stored = await tool(['store', '--label=Sofa Podcasts wallet key', ...ATTRIBUTES], key.toString('base64'));
      if (stored.exitCode !== 0) throw new Error('The keyring did not answer');
      // Read back: a keyring that took it but can't give it back is no keyring.
      const back = await lookup(tool, ATTRIBUTES).catch(() => null);
      if (!(back instanceof Buffer && back.equals(key))) throw new Error('The keyring did not keep the key');
      return key;
    },
    async forget() {
      await tool(['clear', ...ATTRIBUTES]);
      // Gone only when the keyring positively says it has none; anything else stays pending.
      if (await lookup(tool, ATTRIBUTES) !== 'absent') throw new Error('The keyring still has the key');
    },
  };
}

/** A file only this account can read, for a PC without a keyring. */
export function fileKeys(path: string): KeyStore {
  return {
    kind: 'file',
    async get() {
      try { const text = readFileSync(path, 'utf8').trim(); return KEY.test(text) ? Buffer.from(text, 'base64') : null; } catch { return null; }
    },
    async create() {
      const key = randomBytes(32);
      writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600 });
      return key;
    },
    async forget() {
      rmSync(path, { force: true });
    },
  };
}

export function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

export function unseal(key: Buffer, sealed: string): string {
  const [iv, tag, body] = sealed.split('.').map((b) => Buffer.from(b, 'base64'));
  if (!iv || !tag || !body) throw new Error('Not a sealed value');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}
