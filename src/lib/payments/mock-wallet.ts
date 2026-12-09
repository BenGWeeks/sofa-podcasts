/**
 * A wallet that moves no money: it records each request and answers as configured. Used by the
 * tests, and by NWC_MOCK=true for trying the screens. It cannot reach any network.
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
  /** Destinations (pubkeys or invoices) that fail with a definite error. */
  readonly failFor = new Set<string>();
  /** Destinations that fail as a timeout (indefinite). */
  readonly timeoutFor = new Set<string>();

  async payKeysend(req: KeysendRequest): Promise<{ preimage?: string }> {
    this.calls.push({ method: 'pay_keysend', amountMsats: req.amountMsats, pubkey: req.pubkey, tlvRecords: req.tlvRecords });
    if (this.failFor.has(req.pubkey)) throw new PaymentError('Mock wallet refused', 'refused');
    if (this.timeoutFor.has(req.pubkey)) throw new PaymentError('Mock wallet timed out', 'unknown');
    return { preimage: '00'.repeat(32) };
  }

  async payInvoice(invoice: string, amountMsats: number): Promise<{ preimage?: string }> {
    this.calls.push({ method: 'pay_invoice', amountMsats, invoice });
    if (this.failFor.has(invoice)) throw new PaymentError('Mock wallet refused', 'refused');
    return { preimage: '00'.repeat(32) };
  }
}
