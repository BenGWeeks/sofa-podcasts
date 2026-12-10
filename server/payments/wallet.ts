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
  /**
   * The payment's preimage, chosen here (NIP-47 pay_keysend's `preimage`): the wallet sends it in
   * the keysend record, so the payment's hash, sha256 of it, is known before it goes and is the
   * reference shown if it needs checking in the wallet.
   */
  preimage: string;
}

export interface PayOptions {
  /**
   * Asked immediately before each payment request is published (on every relay tried): false
   * means payments were switched off or the wallet changed, and nothing is sent.
   */
  stillAllowed: () => boolean;
}

export interface Wallet {
  readonly kind: 'nwc' | 'mock';
  payKeysend(req: KeysendRequest, opts: PayOptions): Promise<{ preimage: string }>;
  /** `paymentHash`: the invoice's, which the wallet's preimage must hash to. */
  payInvoice(invoice: string, amountMsats: number, paymentHash: string, opts: PayOptions): Promise<{ preimage: string }>;
}

/** The code on a `not-sent` PaymentError when stillAllowed() said no. */
export const STOPPED = 'STOPPED';

/**
 * Why a payment failed, and how sure we are that no money moved:
 * - `not-sent`: the request never left this PC (no relay reached): safe to try another relay;
 * - `refused`: the wallet answered with an error that means it did not pay (see
 *   UNPAID_CODES): nothing was paid;
 * - `unknown`: anything else once the request went out (a timeout, a dropped relay, a relay
 *   that refused it, any other wallet error). It may have paid, so it stays counted and is never
 *   retried.
 */
export type FailureStage = 'not-sent' | 'refused' | 'unknown';

/** NIP-47 error codes that mean the wallet did not pay. Any other code is `unknown`. */
export const UNPAID_CODES = new Set(['RATE_LIMITED', 'NOT_IMPLEMENTED', 'INSUFFICIENT_BALANCE', 'QUOTA_EXCEEDED', 'RESTRICTED', 'UNAUTHORIZED']);

export class PaymentError extends Error {
  readonly stage: FailureStage;
  /** The wallet's error code, when it gave one of UNPAID_CODES. */
  readonly code?: string;
  constructor(message: string, stage: FailureStage, code?: string) {
    super(message);
    this.stage = stage;
    this.code = code;
  }
  /** Certain that nothing was paid: the budget gets the amount back. */
  get definite(): boolean {
    return this.stage !== 'unknown';
  }
}
