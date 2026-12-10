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
import { generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import { BunkerSigner, createNostrConnectURI, parseBunkerInput, type BunkerPointer } from 'nostr-tools/nip46';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';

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

/** Connected: the live signer has no more use for the secret either. */
function forgetSecret(signer: BunkerSigner): void {
  signer.bp = withoutSecret(signer.bp);
}

/** What this app asks the signer for: notes and statuses, nothing else. */
export const PERMISSIONS = ['get_public_key', 'sign_event:1', 'sign_event:30315'];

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

export function startPairing(options: PairingOptions): Pairing {
  const clientSecret = generateSecretKey();
  const secret = bytesToHex(generateSecretKey()).slice(0, 16);
  const uri = pairingUri(clientSecret, secret, options);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 5 * 60_000);
  const session = BunkerSigner.fromURI(clientSecret, uri, {}, abort.signal).then(async (signer) => {
    clearTimeout(timer);
    forgetSecret(signer);
    const userPubkey = await signer.getPublicKey();
    return { signer: signer as Signer, saved: { clientSecret: bytesToHex(clientSecret), bunker: withoutSecret(signer.bp), userPubkey } };
  });
  return { uri, session, cancel: () => { clearTimeout(timer); abort.abort(); } };
}

export async function connectBunker(input: string): Promise<{ signer: Signer; saved: SavedSession }> {
  if (looksLikePrivateKey(input)) throw new SignerInputError('That is a private key. Never paste it anywhere: use a bunker:// string from your signer app instead.');
  if (!input.trim().toLowerCase().startsWith('bunker://')) throw new SignerInputError('That is not a bunker:// string');
  const pointer = await parseBunkerInput(input.trim());
  if (!pointer) throw new SignerInputError('That bunker:// string could not be read');
  const clientSecret = generateSecretKey();
  const signer = BunkerSigner.fromBunker(clientSecret, pointer);
  await signer.connect();
  forgetSecret(signer);
  const userPubkey = await signer.getPublicKey();
  return { signer: signer as Signer, saved: { clientSecret: bytesToHex(clientSecret), bunker: withoutSecret(pointer), userPubkey } };
}

export function resumeSession(saved: SavedSession): Signer {
  return BunkerSigner.fromBunker(hexToBytes(saved.clientSecret), saved.bunker) as Signer;
}

export function isSavedSession(value: unknown): value is SavedSession {
  const v = value as SavedSession;
  return !!v && typeof v.clientSecret === 'string' && /^[0-9a-f]{64}$/.test(v.clientSecret)
    && typeof v.userPubkey === 'string' && /^[0-9a-f]{64}$/.test(v.userPubkey)
    && !!v.bunker && typeof v.bunker.pubkey === 'string' && Array.isArray(v.bunker.relays);
}
