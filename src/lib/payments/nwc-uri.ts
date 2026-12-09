/**
 * Nostr Wallet Connect (NIP-47) connection strings:
 *   nostr+walletconnect://<wallet pubkey>?relay=wss://...&secret=<hex>[&lud16=...]
 * Parsed strictly, on the server only. Errors are plain words and never echo the string.
 */
import { getPublicKey } from 'nostr-tools/pure';

export interface NwcConnection {
  walletPubkey: string;
  relays: string[];
  /** The client secret: signs requests and decrypts answers. Never logged, never sent to the page. */
  secret: string;
}

export class NwcUriError extends Error {}

const SCHEME = 'nostr+walletconnect://';
const HEX64 = /^[0-9a-f]{64}$/;
export const MAX_NWC_URI = 2048;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const fail = (why: string): never => { throw new NwcUriError(why); };

export function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function relayUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return fail('A relay address in it is not valid'); }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && LOOPBACK.has(url.hostname))) fail('Its relay must use a secure (wss://) address');
  if (!url.hostname || url.username || url.password) fail('A relay address in it is not valid');
  url.hash = '';
  return url.href;
}

export function parseNwcUri(input: unknown): NwcConnection {
  if (typeof input !== 'string') return fail('That is not a wallet connection');
  const text = input.trim();
  if (text.length > MAX_NWC_URI) fail('That is too long to be a wallet connection');
  if (!text.toLowerCase().startsWith(SCHEME)) fail('That is not a Nostr Wallet Connect string (it starts nostr+walletconnect://)');
  const rest = text.slice(SCHEME.length);
  const q = rest.indexOf('?');
  if (q < 0) fail('That wallet connection has no relay or secret');
  const walletPubkey = rest.slice(0, q).replace(/\/$/, '').toLowerCase();
  if (!HEX64.test(walletPubkey)) fail('That wallet connection has an invalid wallet key');
  const params = new URLSearchParams(rest.slice(q + 1));
  const secrets = params.getAll('secret');
  if (secrets.length !== 1) fail('That wallet connection needs exactly one secret');
  const secret = secrets[0]!.toLowerCase();
  if (!HEX64.test(secret)) fail('That wallet connection has an invalid secret');
  try { getPublicKey(hexBytes(secret)); } catch { fail('That wallet connection has an invalid secret'); }
  const relays = [...new Set(params.getAll('relay').map(relayUrl))];
  if (!relays.length) fail('That wallet connection has no relay');
  if (relays.length > 5) fail('That wallet connection lists too many relays');
  return { walletPubkey, relays, secret };
}

/** A short label for the Settings screen: the wallet's key, shortened. Never the secret. */
export function walletLabel(conn: NwcConnection): string {
  return `${conn.walletPubkey.slice(0, 8)}…${conn.walletPubkey.slice(-4)}`;
}
