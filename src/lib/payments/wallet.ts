/** What the payment service needs from a wallet. The real one is NWC; tests use MockWallet. */

export interface TlvRecord {
  type: number;
  /** Hex-encoded value. */
  value: string;
}

export interface KeysendRequest {
  amountMsats: number;
  pubkey: string;
  tlvRecords: TlvRecord[];
}

export interface Wallet {
  readonly kind: 'nwc' | 'mock';
  payKeysend(req: KeysendRequest): Promise<{ preimage?: string }>;
  payInvoice(invoice: string, amountMsats: number): Promise<{ preimage?: string }>;
}

/**
 * Why a payment failed, and how sure we are that no money moved:
 * - `not-sent`: the request never left (no relay reached): safe to try another relay;
 * - `refused`: the wallet answered no: nothing was paid;
 * - `unknown`: the request went out but no answer came (a timeout, a dropped relay). It may
 *   have paid, so it is counted as spent and never retried.
 */
export type FailureStage = 'not-sent' | 'refused' | 'unknown';

export class PaymentError extends Error {
  readonly stage: FailureStage;
  constructor(message: string, stage: FailureStage) {
    super(message);
    this.stage = stage;
  }
  /** Certain that nothing was paid: today's budget gets the amount back. */
  get definite(): boolean {
    return this.stage !== 'unknown';
  }
}
