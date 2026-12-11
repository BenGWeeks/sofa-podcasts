/**
 * Lightning address (LUD-16) → LNURL-pay (LUD-06) → invoice. Every address must be https, the
 * amount must be one the recipient takes, the comment (LUD-12) is cut to what it allows.
 * The metadata must name this Lightning address and no other (`text/identifier`, LUD-16, or
 * `text/email`, compared exactly, case aside): it is what the invoice is bound to. The invoice is
 * decoded in full: its amount must be exactly what was asked, its description hash must be the
 * SHA-256 of that exact metadata (so it is the invoice for this address and request), and it must
 * not have expired (no expiry field means BOLT 11's default, an hour). A verify address (LUD-21)
 * is kept if it is https. The address's server is still trusted to issue the invoice.
 *
 * A zap (NIP-57, server/payments/zap.ts): only if the address takes zaps. The zap request goes in
 * the `nostr` parameter (no comment: the message is the request's content), and the invoice's
 * description hash must be the SHA-256 of that exact request JSON instead of the metadata's.
 */
import { createHash } from 'node:crypto';
import { decodeInvoice, InvoiceError, type DecodedInvoice } from './bolt11.ts';
import { isLightningAddress } from '../../src/lib/value.ts';
import { zapReceiptKey } from './zap.ts';

/** `noRedirects`: the answer must come from that address itself (a redirect is refused). */
export type JsonFetch = (url: string, options?: { noRedirects?: boolean }) => Promise<unknown>;

export class LnurlError extends Error {}

/**
 * The recipient's invoice for a zap describes something other than the exact zap request sent
 * (its server re-serialised it, or ignored the `nostr` parameter): not used. The caller may ask
 * again for a plain boost (QrBoosts.invoice), which gets every check a plain boost gets.
 */
export class ZapNotAccepted extends LnurlError {
  /** The dropped invoice's payment hash: a plain boost asked for after it must not be that invoice. */
  readonly paymentHash: string;
  constructor(message: string, paymentHash: string) {
    super(message);
    this.paymentHash = paymentHash;
  }
}

/** Set here, never taken from the callback URL the address gave (so each is sent once only). */
const RESERVED_PARAMS = ['amount', 'comment', 'nostr'] as const;

/** An invoice is not used with less than this left. */
export const MIN_INVOICE_LIFE_MS = 30_000;
/** How far ahead of this PC's clock an invoice's timestamp may be. */
export const MAX_FUTURE_MS = 5_000;
/** BOLT 11: an invoice with no `x` field expires an hour after its timestamp. */
export const DEFAULT_EXPIRY_SECONDS = 3600;

/**
 * Who the metadata says it pays: every `text/identifier` and `text/email` entry. Throws unless
 * there is at least one and every one is `address` (case aside), so the invoice can't be one for
 * another address on the same server.
 */
export function checkMetadataIdentity(metadata: string, address: string): void {
  let entries: unknown;
  try { entries = JSON.parse(metadata); } catch { throw new LnurlError('The Lightning address sent metadata that could not be read'); }
  if (!Array.isArray(entries) || !entries.every((e) => Array.isArray(e) && typeof e[0] === 'string')) throw new LnurlError('The Lightning address sent metadata that could not be read');
  const named = (entries as unknown[][]).filter((e) => e[0] === 'text/identifier' || e[0] === 'text/email');
  if (!named.length) throw new LnurlError('The Lightning address does not say who it is for');
  const want = address.toLowerCase();
  if (!named.every((e) => typeof e[1] === 'string' && e[1].toLowerCase() === want)) throw new LnurlError('The Lightning address says it is for someone else');
}

export interface LnurlInvoice {
  invoice: string;
  decoded: DecodedInvoice;
  /** When it expires (ms, wall clock). */
  expiresAt: number;
  /** LUD-21: asks the recipient whether it has been paid. */
  verify?: string;
  /** Asked for as a zap, and the address took it as one (its description hash is the zap request's). */
  zap: boolean;
}

export interface PayParams {
  raw: Record<string, unknown>;
  callback: URL;
  min: number;
  max: number;
  metadata: string;
}

/** The address's LNURL-pay answer, checked: a pay request with an https callback and amounts. */
export async function readPayParams(address: string, getJson: JsonFetch): Promise<PayParams> {
  if (!isLightningAddress(address)) throw new LnurlError('Not a Lightning address');
  const [user, domain] = address.split('@') as [string, string];
  const params = await getJson(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`) as Record<string, unknown>;
  if (!params || typeof params !== 'object' || params.status === 'ERROR') throw new LnurlError('The Lightning address did not answer');
  if (params.tag !== 'payRequest' || typeof params.callback !== 'string' || typeof params.metadata !== 'string') throw new LnurlError('The Lightning address is not a pay request');
  const callback = https(params.callback, 'callback');
  const min = Number(params.minSendable), max = Number(params.maxSendable);
  if (!(min > 0 && max >= min)) throw new LnurlError('The Lightning address gave no amounts it accepts');
  return { raw: params, callback, min, max, metadata: params.metadata };
}

const https = (value: unknown, what: string): URL => {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new LnurlError(`The Lightning address gave a bad ${what}`); }
  if (url.protocol !== 'https:') throw new LnurlError(`The Lightning address ${what} is not https`);
  return url;
};

/**
 * `zapRequest`: a zap request JSON already checked (zap.ts). Used only if the address takes zaps;
 * otherwise this is a plain request (with the comment), and `zap` is false.
 * `refusedPaymentHash`: the payment hash of an invoice already dropped (ZapNotAccepted). An
 * invoice with that payment hash is refused, so a server that ignores `nostr` and hands back the
 * same invoice can't get it shown.
 */
export async function requestInvoice(address: string, amountMsats: number, comment: string | undefined, getJson: JsonFetch, now: () => number = Date.now, zapRequest?: string, refusedPaymentHash?: string): Promise<LnurlInvoice> {
  const { raw: params, callback, min, max, metadata } = await readPayParams(address, getJson);
  if (!(amountMsats >= min && amountMsats <= max)) {
    throw new LnurlError(`This recipient takes ${Math.ceil(min / 1000).toLocaleString('en')} to ${Math.floor(max / 1000).toLocaleString('en')} sats`);
  }
  checkMetadataIdentity(metadata, address);
  // The callback the address gave may already carry any of these: dropped, so only the values set
  // here are sent (one of each), and a plain request never carries a `nostr` from anywhere.
  for (const name of RESERVED_PARAMS) callback.searchParams.delete(name);
  callback.hash = '';
  callback.searchParams.set('amount', String(amountMsats));
  const zap = !!zapRequest && zapReceiptKey(params) !== null;
  const allowed = Math.max(0, Math.floor(Number(params.commentAllowed) || 0));
  if (!zap && comment && allowed > 0) callback.searchParams.set('comment', comment.slice(0, allowed));
  // The zap request percent-encoded as NIP-57 has it (encodeURIComponent: a space is %20, never
  // the form encoding's '+', which a server may read back as a plus). `amount` is always in the
  // query by now, so it is appended with '&'.
  const href = zap ? `${callback.href}&nostr=${encodeURIComponent(zapRequest!)}` : callback.href;
  const answer = await getJson(href) as Record<string, unknown>;
  // A server that answers a zap request with an error (or no invoice) is not asked again as a
  // plain boost: only an invoice that isn't for the zap is (ZapNotAccepted, below).
  if (!answer || typeof answer !== 'object' || answer.status === 'ERROR' || typeof answer.pr !== 'string') throw new LnurlError('The Lightning address gave no invoice');
  let decoded: DecodedInvoice;
  try { decoded = decodeInvoice(answer.pr); } catch (e) { throw new LnurlError(e instanceof InvoiceError ? e.message : 'The invoice could not be read'); }
  if (refusedPaymentHash !== undefined && decoded.paymentHash === refusedPaymentHash) throw new LnurlError('The recipient’s server sent the invoice it made for the zap again');
  if (decoded.amountMsats !== amountMsats) throw new LnurlError('The invoice amount does not match');
  // Dated more than a few seconds ahead of this PC's clock: one of the two clocks is wrong, so how
  // long it has left can't be worked out. Not used.
  if (decoded.timestamp * 1000 > now() + MAX_FUTURE_MS) throw new LnurlError('The recipient’s invoice is dated in the future: check this PC’s clock');
  const expiresAt = (decoded.timestamp + (decoded.expirySeconds ?? DEFAULT_EXPIRY_SECONDS)) * 1000;
  if (expiresAt - now() < MIN_INVOICE_LIFE_MS) throw new LnurlError('That code had too little time left. Make a new one.');
  // Last, once every other check has passed: a zap's invoice describes the zap request (NIP-57);
  // any other, the metadata (LUD-06). Only a zap invoice that is good in every other way but this
  // is ZapNotAccepted (which the caller may follow with a plain boost); anything else wrong with
  // it is a plain error, not asked again.
  const described = createHash('sha256').update(zap ? zapRequest! : metadata, 'utf8').digest('hex');
  if (decoded.descriptionHash !== described) {
    if (zap) throw new ZapNotAccepted('The invoice is not for this zap (its description hash does not match)', decoded.paymentHash);
    throw new LnurlError('The invoice is not for this Lightning address (its description hash does not match)');
  }
  const result: LnurlInvoice = { invoice: answer.pr, decoded, expiresAt, zap };
  // Only an https verify address is asked; any other is ignored (the TV then can't say it was paid).
  if (typeof answer.verify === 'string') { try { result.verify = https(answer.verify, 'verify address').href; } catch { /* not asked */ } }
  return result;
}
