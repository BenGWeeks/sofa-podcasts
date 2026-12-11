/**
 * Boosting by QR code, the default: the server asks the show's Lightning address for an invoice
 * (checked in full by lnurl.ts) and the TV shows it; the person pays it with their phone's
 * wallet, approving it there. Nothing that can spend is on the TV, so no budget is needed. One
 * code pays one recipient: the Lightning address with the largest split. A boost message goes in
 * the invoice's comment only, or, for a zap (`zaps` on: server/payments/zap.ts), the signed zap
 * request's content.
 */
import { createHash } from 'node:crypto';
import { cleanBoostMessage, type QrBoostRequest, type QrInvoice, type ZapTarget } from '../../shared/payments.ts';
import { cleanValueBlock, isUnusable, qrRecipient, UNUSABLE_MESSAGE, type ValueRecipient } from '../../src/lib/value.ts';
import { clockSynced as systemClockSynced, type ClockSynced } from './clock-sync.ts';
import { DEFAULT_EXPIRY_SECONDS, readPayParams, requestInvoice, ZapNotAccepted, type JsonFetch, type LnurlInvoice } from './lnurl.ts';
import { checkZapRequest, recipientKey, zapReceiptKey } from './zap.ts';

export const MAX_QR_SATS = 1_000_000;
/** A code is shown for this long at most, even if its invoice lasts longer. */
export const MAX_QR_MS = 10 * 60_000;

export const CLOCK_NOT_SET = 'This PC’s clock isn’t set automatically, so a code can’t be timed.';

export class QrRefused extends Error {
  readonly needsWallet: boolean;
  constructor(message: string, needsWallet = false) { super(message); this.needsWallet = needsWallet; }
}

interface Open { invoice: string; paymentHash: string; verify?: string; expiresAt: number }

export class QrBoosts {
  #getJson: JsonFetch;
  #now: () => number;
  #clockSynced: ClockSynced;
  #open = new Map<string, Open>();
  #zaps: boolean;

  constructor(getJson: JsonFetch, now: () => number = Date.now, synced: ClockSynced = systemClockSynced(), zaps = false) {
    this.#getJson = getJson;
    this.#zaps = zaps;
    this.#clockSynced = synced;
    this.#now = now;
  }

  /** Who a code would pay (the rule is qrRecipient's), or why there can't be one. */
  static recipient(valueInput: unknown): ValueRecipient {
    // An episode's own block that can't be used: no code at all (never one for the show instead).
    if (isUnusable(valueInput)) throw new QrRefused(UNUSABLE_MESSAGE);
    const value = cleanValueBlock(valueInput);
    if (!value) throw new QrRefused('This episode does not take Lightning payments');
    const best = qrRecipient(value);
    if (!best) throw new QrRefused('This show needs a connected wallet', true);
    return best;
  }

  /**
   * Can a boost to this value block's QR recipient be a zap? Who it would zap, or null (then it
   * is a plain boost). Never throws: anything missing or wrong is just "not a zap".
   */
  async zapTarget(valueInput: unknown): Promise<ZapTarget | null> {
    if (!this.#zaps) return null;
    try {
      const { address } = QrBoosts.recipient(valueInput);
      if (!zapReceiptKey((await readPayParams(address, this.#getJson)).raw)) return null;
      const pubkey = await recipientKey(address, this.#getJson);
      return pubkey ? { pubkey, address } : null;
    } catch { return null; }
  }

  async invoice(req: QrBoostRequest): Promise<QrInvoice> {
    const sats = req?.sats;
    if (typeof sats !== 'number' || !Number.isInteger(sats) || sats < 1 || sats > MAX_QR_SATS) throw new QrRefused('Choose a whole number of sats');
    const recipient = QrBoosts.recipient(req?.value);
    const message = cleanBoostMessage(req.message);
    // A code is timed by this PC's clock: only when it is set automatically (NTP) is that trusted.
    if (!await this.#clockSynced()) throw new QrRefused(CLOCK_NOT_SET);
    // A zap only if the request is exactly one for this boost, to whoever the address names now.
    let zapRequest: string | undefined;
    if (this.#zaps && typeof req.zap === 'string') {
      const target = await this.zapTarget(req.value);
      if (target && checkZapRequest(req.zap, { p: target.pubkey, amountMsats: sats * 1000, message, now: this.#now() })) zapRequest = req.zap;
    }
    // A recipient that says it takes zaps but whose invoice doesn't describe this exact zap request:
    // that invoice is dropped (never shown), and it is asked for once more as a plain boost, with
    // the same amount and message and every check a plain boost gets. The page says so.
    let got: LnurlInvoice;
    let zapRefused = false;
    try {
      got = await requestInvoice(recipient.address, sats * 1000, message || undefined, this.#getJson, this.#now, zapRequest);
    } catch (e) {
      if (!(zapRequest && e instanceof ZapNotAccepted)) throw e;
      // Never the invoice just dropped: a server that ignored `nostr` may send the same one again.
      got = await requestInvoice(recipient.address, sats * 1000, message || undefined, this.#getJson, this.#now, undefined, e.paymentHash);
      zapRefused = true;
    }
    const now = this.#now();
    this.#sweep();
    const id = crypto.randomUUID();
    this.#open.set(id, { invoice: got.invoice, paymentHash: got.decoded.paymentHash, verify: got.verify, expiresAt: got.expiresAt });
    // Both: the page also times them from when it asked, so time on the way can only shorten them.
    const expiresInMs = got.expiresAt - now;
    // Never shown for longer than the invoice's whole signed life (`x`) either: a PC clock that is
    // behind would otherwise think it has longer left than it ever had.
    const lifetimeMs = (got.decoded.expirySeconds ?? DEFAULT_EXPIRY_SECONDS) * 1000;
    return { id, invoice: got.invoice, recipient: recipient.name || recipient.address, address: recipient.address, sats, expiresAt: got.expiresAt, expiresInMs, showForMs: Math.min(expiresInMs, lifetimeMs, MAX_QR_MS), verifiable: !!got.verify, zap: got.zap, ...(zapRefused ? { zapRefused: true as const } : {}) };
  }

  /**
   * Has it been paid? Only true with proof: a preimage, from the recipient's verify address,
   * that hashes to this invoice's payment hash. null: the recipient can't say, or gave no proof.
   */
  async paid(id: unknown): Promise<boolean | null> {
    const open = typeof id === 'string' ? this.#open.get(id) : undefined;
    if (!open?.verify || open.expiresAt < this.#now()) return null;
    // Any answer that isn't one (an error status, a failed request): not known yet, asked again.
    let answer: Record<string, unknown>;
    try { answer = await this.#getJson(open.verify) as Record<string, unknown>; } catch { return null; }
    if (!answer || typeof answer !== 'object' || answer.status === 'ERROR' || answer.settled !== true) return null;
    if (typeof answer.preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(answer.preimage)) return null;
    return createHash('sha256').update(Buffer.from(answer.preimage, 'hex')).digest('hex') === open.paymentHash ? true : null;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, o] of this.#open) if (o.expiresAt < now) this.#open.delete(id);
  }
}
