/**
 * Lightning address (LUD-16) → LNURL-pay (LUD-06) → invoice. Every address must be https, the
 * amount must be one the recipient takes, the comment (LUD-12) is cut to what it allows, and the
 * invoice is decoded in full: its amount must be exactly what was asked, its description hash
 * must be the SHA-256 of the exact metadata the address sent (so it is the invoice for this
 * request, not another one), and it must say when it expires and not have expired. A verify
 * address (LUD-21) is kept if it is https.
 */
import { createHash } from 'node:crypto';
import { decodeInvoice, InvoiceError, type DecodedInvoice } from './bolt11.ts';
import { isLightningAddress } from '../../src/lib/value.ts';

export type JsonFetch = (url: string) => Promise<unknown>;

export class LnurlError extends Error {}

/** An invoice is not used with less than this left. */
export const MIN_INVOICE_LIFE_MS = 30_000;

export interface LnurlInvoice {
  invoice: string;
  decoded: DecodedInvoice;
  /** When it expires (ms, wall clock). */
  expiresAt: number;
  /** LUD-21: asks the recipient whether it has been paid. */
  verify?: string;
}

const https = (value: unknown, what: string): URL => {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new LnurlError(`The Lightning address gave a bad ${what}`); }
  if (url.protocol !== 'https:') throw new LnurlError(`The Lightning address ${what} is not https`);
  return url;
};

export async function requestInvoice(address: string, amountMsats: number, comment: string | undefined, getJson: JsonFetch, now: () => number = Date.now): Promise<LnurlInvoice> {
  if (!isLightningAddress(address)) throw new LnurlError('Not a Lightning address');
  const [user, domain] = address.split('@') as [string, string];
  const params = await getJson(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`) as Record<string, unknown>;
  if (!params || typeof params !== 'object' || params.status === 'ERROR') throw new LnurlError('The Lightning address did not answer');
  if (params.tag !== 'payRequest' || typeof params.callback !== 'string' || typeof params.metadata !== 'string') throw new LnurlError('The Lightning address is not a pay request');
  const callback = https(params.callback, 'callback');
  const min = Number(params.minSendable), max = Number(params.maxSendable);
  if (!(min > 0 && max >= min)) throw new LnurlError('The Lightning address gave no amounts it accepts');
  if (!(amountMsats >= min && amountMsats <= max)) {
    throw new LnurlError(`This recipient takes ${Math.ceil(min / 1000).toLocaleString('en')} to ${Math.floor(max / 1000).toLocaleString('en')} sats`);
  }
  callback.searchParams.set('amount', String(amountMsats));
  const allowed = Math.max(0, Math.floor(Number(params.commentAllowed) || 0));
  if (comment && allowed > 0) callback.searchParams.set('comment', comment.slice(0, allowed));
  const answer = await getJson(callback.href) as Record<string, unknown>;
  if (!answer || typeof answer !== 'object' || answer.status === 'ERROR' || typeof answer.pr !== 'string') throw new LnurlError('The Lightning address gave no invoice');
  let decoded: DecodedInvoice;
  try { decoded = decodeInvoice(answer.pr); } catch (e) { throw new LnurlError(e instanceof InvoiceError ? e.message : 'The invoice could not be read'); }
  if (decoded.amountMsats !== amountMsats) throw new LnurlError('The invoice amount does not match');
  const metadataHash = createHash('sha256').update(params.metadata, 'utf8').digest('hex');
  if (decoded.descriptionHash !== metadataHash) throw new LnurlError('The invoice is not for this Lightning address (its description hash does not match)');
  if (decoded.expirySeconds === null) throw new LnurlError('The invoice does not say when it expires');
  const expiresAt = (decoded.timestamp + decoded.expirySeconds) * 1000;
  if (expiresAt - now() < MIN_INVOICE_LIFE_MS) throw new LnurlError('The recipient sent an invoice that has expired');
  const result: LnurlInvoice = { invoice: answer.pr, decoded, expiresAt };
  // Only an https verify address is asked; any other is ignored (the TV then can't say it was paid).
  if (typeof answer.verify === 'string') { try { result.verify = https(answer.verify, 'verify address').href; } catch { /* not asked */ } }
  return result;
}
