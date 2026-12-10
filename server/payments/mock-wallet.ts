/**
 * A wallet that moves no money: it records each request and answers as configured. Used by the
 * tests and the test server only. It cannot reach any network.
 */
import { PaymentError, type KeysendRequest, type Wallet } from './wallet.ts';

export interface MockCall {
  method: 'pay_keysend' | 'pay_invoice';
  amountMsats: number;
  pubkey?: string;
  invoice?: string;
  tlvRecords?: KeysendRequest['tlvRecords'];
}

export class MockWallet implements Wallet {
  readonly kind = 'mock' as const;
  readonly calls: MockCall[] = [];
  /** Destinations (pubkeys or invoices) the wallet says it can't pay (not enough balance). */
  readonly failFor = new Set<string>();
  /** Destinations that time out (it may have paid). */
  readonly timeoutFor = new Set<string>();
  /** Awaited inside each payment, after it is recorded: a slow wallet. */
  slow: (() => Promise<void>) | null = null;

  async #answer(call: MockCall, destination: string): Promise<{ preimage?: string }> {
    this.calls.push(call);
    await this.slow?.();
    if (this.failFor.has(destination)) throw new PaymentError('Mock wallet refused', 'refused', 'INSUFFICIENT_BALANCE');
    if (this.timeoutFor.has(destination)) throw new PaymentError('Mock wallet timed out', 'unknown');
    return { preimage: '00'.repeat(32) };
  }

  payKeysend(req: KeysendRequest): Promise<{ preimage?: string }> {
    return this.#answer({ method: 'pay_keysend', amountMsats: req.amountMsats, pubkey: req.pubkey, tlvRecords: req.tlvRecords }, req.pubkey);
  }

  payInvoice(invoice: string, amountMsats: number): Promise<{ preimage?: string }> {
    return this.#answer({ method: 'pay_invoice', amountMsats, invoice }, invoice);
  }
}
