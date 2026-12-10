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
 * The server checks the zap request itself before passing it to the address, and passes it only
 * in exactly the form the page makes (checkZapRequest): those bytes are what the invoice's
 * description hash must be the SHA-256 of.
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { isZapPodcastId, publicZapRelay, ZAP_ID_KINDS } from '../../shared/payments.ts';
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
    // From the address's own host only: a redirect could hand the answer to another.
    const answer = await getJson(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(user)}`, { noRedirects: true }) as { names?: Record<string, unknown> };
    const names = answer && typeof answer === 'object' && answer.names && typeof answer.names === 'object' ? answer.names : {};
    const key = Object.hasOwn(names, user) ? names[user] : Object.hasOwn(names, user.toLowerCase()) ? names[user.toLowerCase()] : undefined;
    return isNostrPubkey(key) ? key : null;
  } catch { return null; }
}

export interface ZapRequestCheck {
  /** Who is zapped (the recipient's Nostr key). */
  p: string;
  amountMsats: number;
  /** The boost message: the zap request's content must be exactly it. */
  message: string;
  now: number;
}

const FIELDS = ['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig'] as const;

/**
 * Is `json` a zap request for exactly this zap, signed by whoever it names, in exactly the form
 * the page makes? Returns the event, or null (then the boost is a plain one). Nothing else is
 * passed on: no field but NIP-01's seven, in their order, with no spaces or repeated keys (the
 * bytes must be what JSON.stringify makes of the event); no tag but one `p`, one `amount` (two
 * elements each), one `relays` (1 to 8, each as publicZapRelay names it), and `i`/`k` pairs naming
 * the episode or the show as public podcast ids.
 */
export function checkZapRequest(json: unknown, want: ZapRequestCheck): Event | null {
  if (typeof json !== 'string' || json.length > 8192) return null;
  let event: Event;
  try { event = JSON.parse(json) as Event; } catch { return null; }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  // Exactly these bytes: nothing outside the signature can ride along to the address.
  if (Object.keys(event).join() !== FIELDS.join() || JSON.stringify(event, [...FIELDS]) !== json) return null;
  if (event.kind !== ZAP_REQUEST_KIND || !Array.isArray(event.tags) || typeof event.content !== 'string') return null;
  if (!event.tags.every((t) => Array.isArray(t) && t.length >= 2 && t.every((v) => typeof v === 'string'))) return null;
  if (!Number.isInteger(event.created_at) || Math.abs(event.created_at - want.now / 1000) > MAX_ZAP_REQUEST_AGE_S) return null;
  if (event.content !== want.message) return null;
  const named = (name: string) => event.tags.filter((t) => t[0] === name);
  if (!event.tags.every((t) => ['p', 'amount', 'relays', 'i', 'k'].includes(t[0]!))) return null;
  const p = named('p'), amount = named('amount'), relays = named('relays');
  if (p.length !== 1 || p[0]!.length !== 2 || p[0]![1] !== want.p) return null;
  if (amount.length !== 1 || amount[0]!.length !== 2 || amount[0]![1] !== String(want.amountMsats)) return null;
  if (relays.length !== 1 || relays[0]!.length > MAX_ZAP_RELAYS + 1) return null;
  const urls = relays[0]!.slice(1);
  if (!urls.every((r) => publicZapRelay(r) === r) || new Set(urls).size !== urls.length) return null;
  // Podcast ids: for each kind, at most one `i` (a public id of that kind) and exactly as many
  // `k` saying that kind, element for element; no `k` of any other value (an empty one included).
  const ids = named('i'), kinds = named('k');
  if (ids.some((t) => t.length !== 2) || kinds.some((t) => t.length !== 2)) return null;
  if (!kinds.every((t) => (ZAP_ID_KINDS as readonly string[]).includes(t[1]!))) return null;
  for (const kind of ZAP_ID_KINDS) {
    const ofKind = ids.filter((t) => t[1]!.startsWith(`${kind}:`));
    if (ofKind.length > 1 || !ofKind.every((t) => isZapPodcastId(kind, t[1]))) return null;
    if (kinds.filter((t) => t[1] === kind).length !== ofKind.length) return null;
  }
  // An episode's id only with its show's: episode guids are reused across shows.
  if (ids.some((t) => t[1]!.startsWith('podcast:item:guid:')) && !ids.some((t) => t[1]!.startsWith('podcast:guid:'))) return null;
  // Every `i` is of one of those kinds (an id of no known kind is refused).
  if (!ids.every((t) => ZAP_ID_KINDS.some((kind) => t[1]!.startsWith(`${kind}:`) && isZapPodcastId(kind, t[1])))) return null;
  if (!isNostrPubkey(event.pubkey)) return null;
  try { return verifyEvent(event) ? event : null; } catch { return null; }
}
