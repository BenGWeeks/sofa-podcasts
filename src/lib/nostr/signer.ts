/**
 * Signing through a NIP-46 remote signer only (a "bunker", e.g. Amber on a phone): the user's
 * key never reaches this app. Two ways to pair:
 *   - show a nostrconnect:// QR code for the signer app to scan (`startPairing`);
 *   - accept a bunker:// string from the signer (`connectBunker`).
 * What is kept afterwards is only this app's own throwaway client key and the bunker's
 * address (relays + its public key), so the session survives a restart. The one-time secret in a
 * pairing code or bunker:// string is used to connect and then dropped. There is no code
 * here that accepts, stores or uses an nsec.
 */
import { generateSecretKey, getPublicKey, verifyEvent, type Event, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import { BunkerSigner, createNostrConnectURI, parseBunkerInput, type BunkerPointer } from 'nostr-tools/nip46';
import { decrypt, getConversationKey } from 'nostr-tools/nip44';
import { SimplePool, type AbstractSimplePool } from 'nostr-tools/pool';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import { AUTO_STATUS, ZAPS } from '../../../shared/features.ts';

export interface Signer {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<VerifiedEvent>;
  close?(): Promise<void>;
}

/** What is saved to resume a session: no user secret in here. */
export interface SavedSession {
  clientSecret: string;
  bunker: BunkerPointer;
  userPubkey: string;
}

/** The bunker's address only: its secret is for connecting, and is never needed again. */
export function withoutSecret(pointer: BunkerPointer): BunkerPointer {
  return { pubkey: pointer.pubkey, relays: [...pointer.relays], secret: null };
}

/** Given up before it was done: the phone may still answer, but nobody is listening. */
export class PairingCancelled extends Error {}

/** A signer's approval page (its auth_url) worth showing: https, no credentials, not too long; '' otherwise. */
export function approvalPage(url: unknown): string {
  if (typeof url !== 'string' || url.length > 2048) return '';
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.href : '';
  } catch {
    return '';
  }
}

/** What the pairing screen says the app will ask to sign: exactly what PERMISSIONS asks for. */
export function pairingAsks(autoStatus: boolean = AUTO_STATUS, zaps: boolean = ZAPS): string {
  const kinds = ['notes', ...(autoStatus ? ['“now listening” statuses'] : []), ...(zaps ? ['zap requests'] : [])];
  const list = kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : kinds[0];
  return `Sofa Podcasts asks only to sign ${list}. Your private key never leaves your phone.`;
}

/** Every relay of a pairing attempt closed before an answer came: nothing can arrive now. */
export class PairingUnreachable extends Error {}

/** An account key as a signer must give it: 64 lowercase hex characters. */
export function isAccountKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** The pool a signer, or one pairing attempt, owns alone (a fake in tests). */
export type PoolMaker = () => AbstractSimplePool;
const newPool: PoolMaker = () => new SimplePool();

/**
 * A signer for one bunker, pinned to its transport key from the start, with a pool of its own:
 * closing it closes its subscription and every connection of that pool.
 */
export function pinnedSigner(clientSecret: Uint8Array, pointer: BunkerPointer, makePool: PoolMaker = newPool, onAuth?: (url: string) => void): BunkerSigner {
  const pool = makePool();
  // A signer may ask for approval on a web page first (nsec.app): `onAuth` is told its address.
  const signer = BunkerSigner.fromBunker(clientSecret, pointer, { pool, timeout: NIP46_TIMEOUT_MS, ...(onAuth ? { onauth: onAuth } : {}) });
  const close = signer.close?.bind(signer);
  signer.close = async () => {
    try { await close?.(); } finally { pool.destroy(); }
  };
  return signer;
}

/**
 * The rest of pairing, once there is a connection to the phone. Aborted at any point before the
 * end, it fails straight away, and the signer is closed: a late answer pairs nothing.
 */
async function finishPairing(signer: BunkerSigner, pointer: BunkerPointer, clientSecret: Uint8Array, signal: AbortSignal, connect?: () => Promise<unknown>): Promise<{ signer: Signer; saved: SavedSession }> {
  // The bunker as it was pinned: what is saved never follows what the live signer was told since.
  const bunker = withoutSecret(pointer);
  let stop = () => {};
  const given = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new PairingCancelled('Pairing was cancelled'));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  const work = (async () => {
    await connect?.();
    // Connected: the live signer has no more use for the secret.
    signer.bp = withoutSecret(signer.bp);
    return signer.getPublicKey();
  })();
  work.catch(() => undefined); // if given up, how it ends no longer matters
  try {
    const userPubkey: unknown = await Promise.race([given, work]);
    // Checked before it is kept, saved, or asked about anywhere.
    if (!isAccountKey(userPubkey)) throw new Error('The signer answered with something that is not an account key');
    return { signer: signer as Signer, saved: { clientSecret: bytesToHex(clientSecret), bunker, userPubkey } };
  } catch (e) {
    try { await signer.close(); } catch { /* already closed */ }
    throw e;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * How long one request to the phone's signer may wait (signing a note, a status, a zap request).
 * Set on every signer made here, not left to the library's 30 s default: approving a zap on the
 * phone can take longer.
 */
export const NIP46_TIMEOUT_MS = 45_000;

/**
 * What this app asks the signer for: notes; statuses only when "Now listening" is built in, and
 * zap requests only when zaps are; nothing else.
 */
export const PERMISSIONS = ['get_public_key', 'sign_event:1', ...(AUTO_STATUS ? ['sign_event:30315'] : []), ...(ZAPS ? ['sign_event:9734'] : [])];

export class SignerInputError extends Error {}

/** Refuse anything that looks like a private key, in any form. */
export function looksLikePrivateKey(input: string): boolean {
  const t = input.trim().toLowerCase();
  return t.startsWith('nsec1') || t.startsWith('ncryptsec1') || /^[0-9a-f]{64}$/.test(t);
}

export interface Pairing {
  /** Show this as a QR code. */
  uri: string;
  /** Resolves once the signer app has accepted. */
  session: Promise<{ signer: Signer; saved: SavedSession }>;
  cancel(): void;
}

export interface PairingOptions {
  relays: string[];
  appName: string;
  appUrl?: string;
  /** How long to wait for the phone, in ms. */
  timeoutMs?: number;
  /** The pools (one for finding the phone's answer, one for the signer): fakes in tests. */
  discoveryPool?: PoolMaker;
  signerPool?: PoolMaker;
  /** The signer asks for approval on a web page (its auth_url, unchecked: see approvalPage). */
  onAuth?: (url: string) => void;
}

const NOSTR_CONNECT = 24133;

/**
 * Is this the phone's answer to our pairing code? A signed kind 24133 to our client key, whose
 * content (NIP-44, from its author) carries exactly our secret. Checked here, whatever a relay did.
 */
export function pairingAnswer(event: Event, clientSecret: Uint8Array, secret: string): boolean {
  try {
    if (event.kind !== NOSTR_CONNECT || !isAccountKey(event.pubkey)) return false;
    if (!event.tags.some((t) => t[0] === 'p' && t[1] === getPublicKey(clientSecret))) return false;
    // Checked afresh (a copy: never a "verified" mark carried on the object).
    const { id, pubkey, created_at, kind, tags, content, sig } = event;
    if (!verifyEvent({ id, pubkey, created_at, kind, tags, content, sig })) return false;
    const said = JSON.parse(decrypt(event.content, getConversationKey(clientSecret, event.pubkey))) as { result?: unknown };
    return said.result === secret;
  } catch {
    return false;
  }
}

export function pairingUri(clientSecret: Uint8Array, secret: string, options: PairingOptions): string {
  return createNostrConnectURI({
    clientPubkey: getPublicKey(clientSecret),
    relays: options.relays,
    secret,
    perms: PERMISSIONS,
    name: options.appName,
    ...(options.appUrl ? { url: options.appUrl } : {}),
  });
}

/**
 * Show a pairing code and wait for the phone. One attempt, one pool of its own for finding the
 * answer: the first valid answer is claimed at once (a later one, even with the secret, is
 * ignored), then that pool is destroyed and a signer pinned to the answer's author is made, with
 * its own pool. Cancel, or the time running out, settles it at once and closes every relay;
 * after success, cancel does nothing (the signer is the caller's).
 */
export function startPairing(options: PairingOptions): Pairing {
  const clientSecret = generateSecretKey();
  const clientPubkey = getPublicKey(clientSecret);
  const secret = bytesToHex(generateSecretKey()).slice(0, 16);
  const uri = pairingUri(clientSecret, secret, options);
  const relays = [...options.relays];
  // No relay to listen on (none configured, or all filtered out): nothing can ever arrive.
  if (!relays.length) {
    const session = Promise.reject(new PairingUnreachable('No relay is set for pairing'));
    session.catch(() => undefined); // told to whoever listens; never unhandled
    return { uri, session, cancel: () => {} };
  }
  const abort = new AbortController();
  const pool = (options.discoveryPool ?? newPool)();
  let claimed = false, over = false, sub: { close(reason?: string): void } | null = null;
  const closeDiscovery = () => {
    try { sub?.close(); } catch { /* closed */ }
    sub = null;
    try { pool.destroy(); } catch { /* closed */ }
  };
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 5 * 60_000);
  const session = new Promise<{ signer: Signer; saved: SavedSession }>((resolve, reject) => {
    const giveUp = () => {
      if (claimed) return; // the signer stage has its own ending (finishPairing)
      claimed = true;
      closeDiscovery();
      reject(new PairingCancelled('Pairing was cancelled'));
    };
    if (abort.signal.aborted) { giveUp(); return; }
    abort.signal.addEventListener('abort', giveUp, { once: true });
    sub = pool.subscribe(relays, { kinds: [NOSTR_CONNECT], '#p': [clientPubkey], limit: 0 }, {
      onevent: (event: Event) => {
        if (claimed || !pairingAnswer(event, clientSecret, secret)) return;
        claimed = true; // first, before anything else can happen
        abort.signal.removeEventListener('abort', giveUp);
        closeDiscovery();
        const pointer: BunkerPointer = { pubkey: event.pubkey, relays, secret: null };
        let signer: BunkerSigner;
        try { signer = pinnedSigner(clientSecret, pointer, options.signerPool, options.onAuth); } catch (e) { reject(e); return; }
        finishPairing(signer, pointer, clientSecret, abort.signal).then(resolve, reject);
      },
      // Every relay closed (or never opened) with no answer: say so now, not when the time is up.
      onclose: () => {
        if (claimed) return;
        claimed = true;
        abort.signal.removeEventListener('abort', giveUp);
        closeDiscovery();
        reject(new PairingUnreachable('No relay is open for pairing'));
      },
    });
  });
  void session.then(() => { over = true; }, () => { over = true; }).finally(() => clearTimeout(timer));
  return { uri, session, cancel: () => { if (over) return; clearTimeout(timer); abort.abort(); } };
}

export async function connectBunker(input: string, signal: AbortSignal = new AbortController().signal, onAuth?: (url: string) => void): Promise<{ signer: Signer; saved: SavedSession }> {
  if (looksLikePrivateKey(input)) throw new SignerInputError('That is a private key. Never paste it anywhere: use a bunker:// string from your signer app instead.');
  if (!input.trim().toLowerCase().startsWith('bunker://')) throw new SignerInputError('That is not a bunker:// string');
  const pointer = await parseBunkerInput(input.trim());
  if (!pointer) throw new SignerInputError('That bunker:// string could not be read');
  if (signal.aborted) throw new PairingCancelled('Pairing was cancelled');
  const clientSecret = generateSecretKey();
  const signer = pinnedSigner(clientSecret, pointer, newPool, onAuth);
  return finishPairing(signer, pointer, clientSecret, signal, () => signer.connect());
}

export function resumeSession(saved: SavedSession): Signer {
  return pinnedSigner(hexToBytes(saved.clientSecret), saved.bunker) as Signer;
}

export function isSavedSession(value: unknown): value is SavedSession {
  const v = value as SavedSession;
  return !!v && typeof v.clientSecret === 'string' && /^[0-9a-f]{64}$/.test(v.clientSecret)
    && typeof v.userPubkey === 'string' && /^[0-9a-f]{64}$/.test(v.userPubkey)
    && !!v.bunker && typeof v.bunker.pubkey === 'string' && Array.isArray(v.bunker.relays);
}
