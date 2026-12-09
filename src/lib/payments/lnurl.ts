/**
 * Lightning address (LUD-16) → LNURL-pay (LUD-06) → invoice, for value recipients of type
 * "lnaddress". The invoice's amount is checked against what was asked before it is returned.
 */
import { invoiceAmountMsats } from './bolt11.ts';
import { isLightningAddress } from '../value.ts';

export type JsonFetch = (url: string) => Promise<unknown>;

export class LnurlError extends Error {}

export async function invoiceForAddress(address: string, amountMsats: number, comment: string | undefined, getJson: JsonFetch): Promise<string> {
  if (!isLightningAddress(address)) throw new LnurlError('Not a Lightning address');
  const [user, domain] = address.split('@') as [string, string];
  const params = await getJson(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`) as Record<string, unknown>;
  if (!params || typeof params !== 'object' || params.status === 'ERROR') throw new LnurlError('The Lightning address did not answer');
  if (params.tag !== 'payRequest' || typeof params.callback !== 'string') throw new LnurlError('The Lightning address is not a pay request');
  let callback: URL;
  try { callback = new URL(params.callback); } catch { throw new LnurlError('The Lightning address gave a bad callback'); }
  if (callback.protocol !== 'https:') throw new LnurlError('The Lightning address callback is not https');
  const min = Number(params.minSendable), max = Number(params.maxSendable);
  if (!(amountMsats >= min && amountMsats <= max)) throw new LnurlError('That amount is outside what this Lightning address accepts');
  callback.searchParams.set('amount', String(amountMsats));
  const allowed = Number(params.commentAllowed) || 0;
  if (comment && allowed > 0) callback.searchParams.set('comment', comment.slice(0, allowed));
  const answer = await getJson(callback.href) as Record<string, unknown>;
  if (!answer || typeof answer !== 'object' || answer.status === 'ERROR' || typeof answer.pr !== 'string') throw new LnurlError('The Lightning address gave no invoice');
  if (invoiceAmountMsats(answer.pr) !== amountMsats) throw new LnurlError('The invoice amount does not match');
  return answer.pr;
}
