/** Types for value-for-value payments, shared by the page and the server (server/payments/service.ts makes every wallet payment). */
import type { ValueBlock } from '../src/lib/value.ts';

export interface WalletStatus {
  /** A wallet was added from a phone. Its connection string never leaves the server. */
  configured: boolean;
  /** The wallet's public key, shortened, so the person can tell which wallet it is. */
  walletLabel: string | null;
  /** Where the key that unlocks it is kept: the desktop keyring, or a file only this account can read. */
  keptIn: 'keyring' | 'file' | null;
  /** Payments from the wallet are switched on (only ever from the Settings screen). */
  enabled: boolean;
  /** At most this much in tips in any 24 hours (network fees not counted). */
  dailyBudgetSats: number;
  /** Paid, or not yet known to be unpaid, in the last 24 hours. */
  spentSats: number;
  /** No single boost is bigger than this (network fees not counted). */
  maxPaymentSats: number;
  /** The phone's add-wallet page is open. */
  pairing?: boolean;
  /** Something stops payments, or needs the owner to know (said on the Settings screen). */
  problem?: string | null;
  /**
   * Splits that may or may not have been paid: counted against the budget until the owner
   * checks their wallet and says (shown when Boost opens).
   */
  /** Splits that may have gone, by recipient, until the owner says. */
  unresolved?: { id: string; name: string; address: string; account: string | null; sats: number; title: string; ref: string; minutesAgo: number }[];
}

export interface WalletSettingsUpdate {
  enabled?: boolean;
  dailyBudgetSats?: number;
  maxPaymentSats?: number;
}

/**
 * POST /api/wallet/pairing: the address of the one-time page the phone opens, and the session
 * the TV's screen renews and closes (only that one).
 */
export type PairingReply = { ok: true; url: string; expiresAt: number; session: string } | { ok: false; message: string };

/** POST /api/qr/invoice: a boost paid by scanning a code with the phone's own wallet. */
export interface QrBoostRequest {
  sats: number;
  message?: string;
  value: unknown;
  /** ZAPS: a zap request (kind 9734) the paired signer signed, as JSON. Checked, else a plain boost. */
  zap?: string;
}

/** POST /api/qr/zap-target {value}: who a QR boost would zap, if it can be a zap (ZAPS). */
export interface ZapTarget {
  /** The recipient's Nostr key (hex): the zap request's `p`. */
  pubkey: string;
  /** Their Lightning address, so the page can tell it is still the one the code will pay. */
  address: string;
}

export interface QrInvoice {
  /** To ask whether it has been paid (GET /api/qr/paid?id=). */
  id: string;
  /** The BOLT 11 invoice, for the QR code. */
  invoice: string;
  /** Who it pays: one recipient, the Lightning address with the largest split. */
  recipient: string;
  /** That recipient's Lightning address. */
  address: string;
  sats: number;
  /** When the invoice expires: the server's wall clock, in ms (the server runs on the TV). */
  expiresAt: number;
  /** From when the server answered: when the invoice expires. */
  expiresInMs: number;
  /** From now: how long the code is shown (at most ten minutes, never past the invoice). */
  showForMs: number;
  /** The recipient can prove it is paid (LUD-21 with a preimage). */
  verifiable: boolean;
  /** A NIP-57 zap (the invoice describes the signed zap request); false: a plain boost. */
  zap: boolean;
}

/** What a payment is for: written into the boostagram so the podcaster sees it. */
export interface PaymentMeta {
  podcast: string;
  episode: string;
  feedUrl: string;
  podcastGuid?: string;
  episodeGuid?: string;
  /** Where in the episode the listener is, in seconds. */
  timestampSeconds?: number;
  speed?: number;
}

export interface BoostRequest {
  sats: number;
  message?: string;
  senderName?: string;
  value: ValueBlock;
  meta: PaymentMeta;
}

export interface PreparedSplit {
  name: string;
  /** The node key or Lightning address it goes to. */
  address: string;
  sats: number;
  type: 'node' | 'lnaddress';
  /** A shared node's account (its routing record's value), shown on the review. */
  account?: string;
}

/** A boost of the same episode, in the last 24 hours. */
export interface RecentBoost { active: boolean; minutesAgo: number; totalSats: number; paidSats: number; unknownSats: number; unpaidSats: number }

export interface PreparedPayment {
  /** Single-use, short-lived: the only thing that can make the prepared payment happen. */
  confirmId: string;
  /** Boosts of this episode in the last 24 hours, shown before Send. */
  recent?: RecentBoost[];
  totalSats: number;
  /** Exactly what Send pays: Lightning-address invoices are already fetched and checked. */
  splits: PreparedSplit[];
  budgetLeftSats: number;
}

/** paid: the wallet said so. unpaid: certainly not paid. unknown: it may have gone through. */
export type OutcomeStatus = 'paid' | 'unpaid' | 'unknown';

export interface PaymentOutcome {
  name: string;
  address: string;
  sats: number;
  status: OutcomeStatus;
  /** A fixed message from this app (never a wallet's own text). */
  note?: string;
}

export interface PaymentResult {
  paidSats: number;
  /** Sats that may have gone: they stay counted against the budget. */
  unknownSats: number;
  outcomes: PaymentOutcome[];
  budgetLeftSats: number;
}

/** A boost message as it is sent: control characters as spaces, trimmed, at most 500 characters. */
export const cleanBoostMessage = (message: unknown): string => (typeof message === 'string' ? message.replace(/\p{Cc}/gu, ' ').trim().slice(0, 500) : '');

/**
 * A zap receipt's relay, as it may be named in public: wss only, a host (and port) and nothing
 * else. A relay address with a login, a query, a fragment or any path is left out, not cleaned: a
 * path can be an invite or access code as well as a query. Normalised: lower-case host, no default
 * port, no "/". null: not one.
 */
export function publicZapRelay(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  // Read as written, before any parsing tidies it: `wss://`, a host and maybe a port, then nothing
  // or a single "/". (`/tenant/..` would parse to "/", yet it names a path.)
  const text = raw.trim();
  if (!/^wss:\/\/[a-z0-9.-]+(?::\d{1,5})?\/?$/i.test(text)) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
  return `wss://${url.host}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The podcast ids a zap request may name (NIP-73), by their `k`. */
export const ZAP_ID_KINDS = ['podcast:item:guid', 'podcast:guid'] as const;
/**
 * An episode guid that, on its own (whatever feed it came from), may be named in public: 1 to 200
 * characters, no control characters, nothing an address is made of (`/ ? # & = @` or white space,
 * so no link of any kind, with or without a scheme or `//`), not `scheme://` or `www.`, and no
 * word that is a long code (16 or more letters and digits, with a digit: a subscriber's token
 * looks like that). A guid that is a link is then simply not named; the show's id still is. The
 * page also passes it through publicGuid and the show's provenance first.
 */
export function isPublicEpisodeGuid(guid: string): boolean {
  if (guid.length < 1 || guid.length > 200 || /\p{Cc}/u.test(guid)) return false;
  if (/[/?#&=@\s]/u.test(guid)) return false;
  if (/[a-z][a-z0-9+.-]*:\/\/|\bwww\./i.test(guid)) return false;
  return guid.split(/[^a-z0-9]+/i).every((word) => word.length < 16 || !/\d/.test(word));
}

/**
 * Is `value` a podcast id a zap request may carry in an `i` tag, for this `k`? The show's is its
 * podcast:guid, a lower-case UUID; the episode's a guid that isPublicEpisodeGuid passes.
 */
export function isZapPodcastId(kind: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (kind === 'podcast:guid') return value.startsWith('podcast:guid:') && UUID.test(value.slice('podcast:guid:'.length));
  if (kind === 'podcast:item:guid') return value.startsWith('podcast:item:guid:') && isPublicEpisodeGuid(value.slice('podcast:item:guid:'.length));
  return false;
}
