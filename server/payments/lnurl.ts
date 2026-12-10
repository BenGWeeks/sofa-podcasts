/**
 * Lightning address (LUD-16) → LNURL-pay (LUD-06) → invoice. Every address must be https, the
 * amount must be one the recipient takes, the comment (LUD-12) is cut to what it allows, and the
 * invoice's amount must be exactly what was asked. A verify address (LUD-21) is kept if offered.
 */
import { invoiceAmountMsats } from './bolt11.ts';
import { isLightningAddress } from '../../src/lib/value.ts';

export type JsonFetch = (url: string) => Promise<unknown>;

export class LnurlError extends Error {}

export interface LnurlInvoice {
  invoice: string;
  /** LUD-21: asks the recipient whether it has been paid. */
  verify?: string;
}

const https = (value: unknown, what: string): URL => {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new LnurlError(`The Lightning address gave a bad ${what}`); }
  if (url.protocol !== 'https:') throw new LnurlError(`The Lightning address ${what} is not https`);
  return url;
};

export async function requestInvoice(address: string, amountMsats: number, comment: string | undefined, getJson: JsonFetch): Promise<LnurlInvoice> {
  if (!isLightningAddress(address)) throw new LnurlError('Not a Lightning address');
  const [user, domain] = address.split('@') as [string, string];
  const params = await getJson(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`) as Record<string, unknown>;
  if (!params || typeof params !== 'object' || params.status === 'ERROR') throw new LnurlError('The Lightning address did not answer');
  if (params.tag !== 'payRequest' || typeof params.callback !== 'string') throw new LnurlError('The Lightning address is not a pay request');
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
  if (invoiceAmountMsats(answer.pr) !== amountMsats) throw new LnurlError('The invoice amount does not match');
  const result: LnurlInvoice = { invoice: answer.pr };
  // Only an https verify address is asked; any other is ignored (the TV then can't say it was paid).
  if (typeof answer.verify === 'string') { try { result.verify = https(answer.verify, 'verify address').href; } catch { /* not asked */ } }
  return result;
}

export async function invoiceForAddress(address: string, amountMsats: number, comment: string | undefined, getJson: JsonFetch): Promise<string> {
  return (await requestInvoice(address, amountMsats, comment, getJson)).invoice;
}
