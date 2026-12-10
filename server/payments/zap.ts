/**
 * NIP-57 zaps for QR boosts (ZAPS in shared/features.ts). A QR boost is sent as a zap only when
 * everything for one is there; otherwise it is a plain boost, and is called one.
 *
 * - The recipient's Lightning address takes zaps: its LNURL-pay answer has `allowsNostr: true`
 *   and a valid `nostrPubkey` (the key its server signs zap receipts with).
 * - The address names a Nostr account for the recipient: NIP-05 on the same name and domain
 *   (`/.well-known/nostr.json?name=`), a valid key. That is the zap's `p`: who is zapped.
 * - The page sends a zap request (kind 9734) its paired signer signed, which says exactly this:
 *   that `p`, this amount in msats, relays for the receipt, and the message as its content.
 *
 * The server checks the zap request itself (signature, kind, tags, time) before passing it to the
 * address; the invoice's description hash must then be the SHA-256 of that exact request JSON.
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { isLightningAddress } from '../../src/lib/value.ts';
import type { JsonFetch } from './lnurl.ts';

export const ZAP_REQUEST_KIND = 9734;
/** A zap request older or newer than this (against this PC's clock) is not used. */
export const MAX_ZAP_REQUEST_AGE_S = 10 * 60;
export const MAX_ZAP_RELAYS = 8;
const HEX_KEY = /^[0-9a-f]{64}$/;

/** A 32-byte x-only public key (BIP-340) that is a point on the curve. */
export function isNostrPubkey(value: unknown): value is string {
  if (typeof value !== 'string' || !HEX_KEY.test(value)) return false;
  try { schnorr.utils.lift_x(BigInt(`0x${value}`)); return true; } catch { return false; }
}

/** The key the address's server signs zap receipts with, if it takes zaps; else null. */
export function zapReceiptKey(params: Record<string, unknown>): string | null {
  return params.allowsNostr === true && isNostrPubkey(params.nostrPubkey) ? params.nostrPubkey : null;
}

/** NIP-05 for the Lightning address's own name: the recipient's Nostr key, or null. */
export async function recipientKey(address: string, getJson: JsonFetch): Promise<string | null> {
  if (!isLightningAddress(address)) return null;
  const [user, domain] = address.split('@') as [string, string];
  try {
    const answer = await getJson(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(user)}`) as { names?: Record<string, unknown> };
    const names = answer && typeof answer === 'object' && answer.names && typeof answer.names === 'object' ? answer.names : {};
    const key = Object.hasOwn(names, user) ? names[user] : Object.hasOwn(names, user.toLowerCase()) ? names[user.toLowerCase()] : undefined;
    return isNostrPubkey(key) ? key : null;
  } catch { return null; }
}

const wss = (url: unknown): boolean => {
  if (typeof url !== 'string') return false;
  try { return new URL(url).protocol === 'wss:'; } catch { return false; }
};

export interface ZapRequestCheck {
  /** Who is zapped (the recipient's Nostr key). */
  p: string;
  amountMsats: number;
  /** The boost message: the zap request's content must be exactly it. */
  message: string;
  now: number;
}

/**
 * Is `json` a zap request for exactly this zap, signed by whoever it names? Returns the event, or
 * null (then the boost is a plain one).
 */
export function checkZapRequest(json: unknown, want: ZapRequestCheck): Event | null {
  if (typeof json !== 'string' || json.length > 8192) return null;
  let event: Event;
  try { event = JSON.parse(json) as Event; } catch { return null; }
  if (!event || typeof event !== 'object' || event.kind !== ZAP_REQUEST_KIND || !Array.isArray(event.tags)) return null;
  if (!event.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) return null;
  if (typeof event.created_at !== 'number' || Math.abs(event.created_at - want.now / 1000) > MAX_ZAP_REQUEST_AGE_S) return null;
  if (event.content !== want.message) return null;
  const named = (name: string) => event.tags.filter((t) => t[0] === name);
  const p = named('p'), amount = named('amount'), relays = named('relays');
  if (p.length !== 1 || p[0]!.length !== 2 || p[0]![1] !== want.p) return null;
  if (amount.length !== 1 || amount[0]![1] !== String(want.amountMsats)) return null;
  if (relays.length !== 1 || relays[0]!.length < 2 || relays[0]!.length > MAX_ZAP_RELAYS + 1 || !relays[0]!.slice(1).every(wss)) return null;
  // Zapping an event or an addressable event is not what a boost is.
  if (named('e').length || named('a').length) return null;
  if (!isNostrPubkey(event.pubkey)) return null;
  try { return verifyEvent(event) ? event : null; } catch { return null; }
}
