/**
 * A made-up Lightning address for the tests: answers like a LNURL-pay server would, with signed
 * invoices (tests/invoice-fixtures.ts). Nothing here reaches the network.
 */
import { sha256, signedInvoice, type InvoiceOptions } from './invoice-fixtures.ts';

/** LUD-06 metadata naming `address` (LUD-16 `text/identifier`). */
export const metadataFor = (address: string) => JSON.stringify([['text/plain', 'Sats for the show'], ['text/identifier', address]]);
export const METADATA = metadataFor('host@example.com');

export interface FakeAddress {
  getJson: (url: string) => Promise<unknown>;
  urls: string[];
  /** Every invoice handed out, with its preimage. */
  issued: { invoice: string; preimage: string; paymentHash: string }[];
}

export interface FakeAddressOptions {
  /** Seconds, for the invoices' timestamp (the wall clock). */
  now: () => number;
  expiry?: number | null;
  /** Change the invoice (amount, description hash, ...) from what a good server sends. */
  invoice?: (good: InvoiceOptions, msats: number) => InvoiceOptions;
  params?: Record<string, unknown>;
  /** The metadata the address sends (default: it names the address asked for). */
  metadata?: (address: string) => string;
  verify?: string;
  /** Override the callback's answer entirely. */
  answer?: (pr: string) => Record<string, unknown>;
}

export function fakeAddress(o: FakeAddressOptions): FakeAddress {
  const urls: string[] = [];
  const issued: FakeAddress['issued'] = [];
  let metadata = '';
  const getJson = async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname.startsWith('/.well-known/lnurlp/')) {
      metadata = (o.metadata ?? metadataFor)(`${u.pathname.split('/').pop()}@${u.host}`);
      return { tag: 'payRequest', callback: `https://${u.host}/cb`, minSendable: 1000, maxSendable: 1e9, metadata, commentAllowed: 10, ...o.params };
    }
    if (u.pathname === '/cb') {
      const msats = Number(u.searchParams.get('amount'));
      const good: InvoiceOptions = { amount: `${msats / 100}n`, timestamp: Math.floor(o.now() / 1000), descriptionHash: sha256(metadata), ...(o.expiry === null ? {} : { expiry: o.expiry ?? 600 }) };
      const made = signedInvoice(o.invoice ? o.invoice(good, msats) : good);
      issued.push(made);
      return o.answer ? o.answer(made.invoice) : { pr: made.invoice, ...(o.verify ? { verify: o.verify } : {}) };
    }
    if (o.verify && url === o.verify) return { status: 'OK', settled: false };
    throw new Error(`unexpected ${url}`);
  };
  return { getJson, urls, issued };
}
