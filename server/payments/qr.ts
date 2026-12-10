/**
 * Boosting by QR code, the default: the server asks the show's Lightning address for an invoice
 * and the TV shows it; the person pays it with their phone's wallet, approving it there. Nothing
 * that can spend is on the TV, so no budget is needed. One code pays one recipient: the
 * Lightning address with the largest split. A boost message goes in the invoice's comment only.
 */
import type { QrBoostRequest, QrInvoice } from '../../shared/payments.ts';
import { cleanValueBlock, qrRecipient, type ValueRecipient } from '../../src/lib/value.ts';
import { invoiceExpiresAt } from './bolt11.ts';
import { requestInvoice, type JsonFetch } from './lnurl.ts';

export const MAX_QR_SATS = 1_000_000;
/** A code is hidden after this long, even if its invoice lasts longer. */
export const MAX_QR_MS = 10 * 60_000;

export class QrRefused extends Error {
  readonly needsWallet: boolean;
  constructor(message: string, needsWallet = false) { super(message); this.needsWallet = needsWallet; }
}

interface Open { invoice: string; verify?: string; expiresAt: number }

export class QrBoosts {
  #getJson: JsonFetch;
  #now: () => number;
  #open = new Map<string, Open>();

  constructor(getJson: JsonFetch, now: () => number = Date.now) {
    this.#getJson = getJson;
    this.#now = now;
  }

  /** Who a code would pay (the rule is qrRecipient's), or why there can't be one. */
  static recipient(valueInput: unknown): ValueRecipient {
    const value = cleanValueBlock(valueInput);
    if (!value) throw new QrRefused('This episode does not take Lightning payments');
    const best = qrRecipient(value);
    if (!best) throw new QrRefused('This show needs a connected wallet', true);
    return best;
  }

  async invoice(req: QrBoostRequest): Promise<QrInvoice> {
    const sats = req?.sats;
    if (typeof sats !== 'number' || !Number.isInteger(sats) || sats < 1 || sats > MAX_QR_SATS) throw new QrRefused('Choose a whole number of sats');
    const recipient = QrBoosts.recipient(req?.value);
    const message = typeof req.message === 'string' ? req.message.replace(/\p{Cc}/gu, ' ').trim().slice(0, 500) : '';
    const { invoice, verify } = await requestInvoice(recipient.address, sats * 1000, message || undefined, this.#getJson);
    const now = this.#now(), expires = invoiceExpiresAt(invoice);
    if (expires !== null && expires <= now) throw new QrRefused('The recipient sent an invoice that had already expired');
    const expiresAt = Math.min(expires ?? Infinity, now + MAX_QR_MS);
    this.#sweep();
    const id = crypto.randomUUID();
    this.#open.set(id, { invoice, verify, expiresAt });
    return { id, invoice, recipient: recipient.name || recipient.address, sats, expiresAt, verifiable: !!verify };
  }

  /** Has it been paid? null: the recipient can't say (or the code has gone). */
  async paid(id: unknown): Promise<boolean | null> {
    const open = typeof id === 'string' ? this.#open.get(id) : undefined;
    if (!open?.verify || open.expiresAt < this.#now()) return null;
    const answer = await this.#getJson(open.verify) as Record<string, unknown>;
    if (!answer || answer.status === 'ERROR' || (typeof answer.pr === 'string' && answer.pr !== open.invoice)) return null;
    return answer.settled === true;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, o] of this.#open) if (o.expiresAt < now) this.#open.delete(id);
  }
}
