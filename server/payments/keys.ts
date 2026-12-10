/**
 * The key that encrypts the wallet's connection string at rest (AES-256-GCM). It is kept in the
 * desktop keyring when there is one (the Secret Service over the session D-Bus, through
 * `secret-tool`: GNOME Keyring or KWallet), otherwise in a file only this account can read.
 * Removing the wallet removes its key too.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

export interface KeyStore {
  readonly kind: 'keyring' | 'file';
  /** null: there is no key (yet). Throws if the store can't be reached. */
  get(): Promise<Buffer | null>;
  /** A new key, saved. Throws if it could not be saved. */
  create(): Promise<Buffer>;
  forget(): Promise<void>;
}

const ATTRIBUTES = ['application', 'sofa-podcasts', 'purpose', 'wallet-key'];
const KEY = /^[A-Za-z0-9+/]{43}=$/;

function secretTool(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('secret-tool', args, { timeout: 15_000, maxBuffer: 4096 }, (error, stdout) => (error ? reject(new Error('The keyring did not answer')) : resolve(stdout)));
    child.stdin?.end(input ?? '');
  });
}

/** The desktop keyring, as the account running the server reaches it. */
export function keyringKeys(): KeyStore {
  return {
    kind: 'keyring',
    async get() {
      let out: string;
      try { out = (await secretTool(['lookup', ...ATTRIBUTES])).trim(); } catch { return null; } // none, or no keyring
      return KEY.test(out) ? Buffer.from(out, 'base64') : null;
    },
    async create() {
      if (!process.env.DBUS_SESSION_BUS_ADDRESS) throw new Error('No desktop session to find a keyring in');
      const key = randomBytes(32);
      await secretTool(['store', '--label=Sofa Podcasts wallet key', ...ATTRIBUTES], key.toString('base64'));
      // Read back: a keyring that took it but can't give it back is no keyring.
      if (!(await this.get())?.equals(key)) throw new Error('The keyring did not keep the key');
      return key;
    },
    async forget() {
      await secretTool(['clear', ...ATTRIBUTES]).catch(() => undefined);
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
