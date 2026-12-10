/**
 * Boosting by QR code, the default: the server asks the show's Lightning address for an invoice
 * (checked in full by lnurl.ts) and the TV shows it; the person pays it with their phone's
 * wallet, approving it there. Nothing that can spend is on the TV, so no budget is needed. One
 * code pays one recipient: the Lightning address with the largest split. A boost message goes in
 * the invoice's comment only.
 */
import { createHash } from 'node:crypto';
import type { QrBoostRequest, QrInvoice } from '../../shared/payments.ts';
import { cleanValueBlock, qrRecipient, type ValueRecipient } from '../../src/lib/value.ts';
import { requestInvoice, type JsonFetch } from './lnurl.ts';

export const MAX_QR_SATS = 1_000_000;
/** A code is shown for this long at most, even if its invoice lasts longer. */
export const MAX_QR_MS = 10 * 60_000;

export class QrRefused extends Error {
  readonly needsWallet: boolean;
  constructor(message: string, needsWallet = false) { super(message); this.needsWallet = needsWallet; }
}

interface Open { invoice: string; paymentHash: string; verify?: string; expiresAt: number }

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
    const got = await requestInvoice(recipient.address, sats * 1000, message || undefined, this.#getJson, this.#now);
    const now = this.#now();
    this.#sweep();
    const id = crypto.randomUUID();
    this.#open.set(id, { invoice: got.invoice, paymentHash: got.decoded.paymentHash, verify: got.verify, expiresAt: got.expiresAt });
    // Both: the page also times them from when it asked, so time on the way can only shorten them.
    const expiresInMs = got.expiresAt - now;
    return { id, invoice: got.invoice, recipient: recipient.name || recipient.address, address: recipient.address, sats, expiresAt: got.expiresAt, expiresInMs, showForMs: Math.min(expiresInMs, MAX_QR_MS), verifiable: !!got.verify };
  }

  /**
   * Has it been paid? Only true with proof: a preimage, from the recipient's verify address,
   * that hashes to this invoice's payment hash. null: the recipient can't say, or gave no proof.
   */
  async paid(id: unknown): Promise<boolean | null> {
    const open = typeof id === 'string' ? this.#open.get(id) : undefined;
    if (!open?.verify || open.expiresAt < this.#now()) return null;
    const answer = await this.#getJson(open.verify) as Record<string, unknown>;
    if (!answer || typeof answer !== 'object' || answer.status === 'ERROR' || answer.settled !== true) return null;
    if (typeof answer.preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(answer.preimage)) return null;
    return createHash('sha256').update(Buffer.from(answer.preimage, 'hex')).digest('hex') === open.paymentHash ? true : null;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, o] of this.#open) if (o.expiresAt < now) this.#open.delete(id);
  }
}
