/**
 * Signed BOLT 11 invoices made up for the tests: a test node key (never a real node), a real
 * signature and checksum, and whichever fields a test needs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { wordsToBytes } from '../server/payments/bolt11.ts';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
export const TEST_NODE_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
export const TEST_NODE = Buffer.from(secp256k1.getPublicKey(TEST_NODE_KEY, true)).toString('hex');

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}
const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
const numberWords = (n: number, length: number) => Array.from({ length }, (_, i) => Math.floor(n / 32 ** (length - 1 - i)) % 32);
function bytesToWords(bytes: Uint8Array): number[] {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
const field = (type: number, words: number[]) => [type, ...numberWords(words.length, 2), ...words];

export interface InvoiceOptions {
  /** BOLT 11's amount part: '1u' is 100 sats, '' none. */
  amount: string;
  /** Seconds. */
  timestamp: number;
  /** The `x` field; leave out for none. */
  expiry?: number;
  /** The `h` field (hex); leave out for none. */
  descriptionHash?: string;
  preimage?: Buffer;
  key?: Uint8Array;
  /** An `n` field, which must name the signer. */
  payee?: string;
}

/** A signed invoice and its preimage. */
export function signedInvoice(o: InvoiceOptions): { invoice: string; preimage: string; paymentHash: string } {
  const preimage = o.preimage ?? randomBytes(32);
  const paymentHash = sha256(preimage);
  const hrp = `lnbc${o.amount}`;
  const tagged = [...numberWords(o.timestamp, 7), ...field(1, bytesToWords(Buffer.from(paymentHash, 'hex')))];
  if (o.descriptionHash) tagged.push(...field(23, bytesToWords(Buffer.from(o.descriptionHash, 'hex'))));
  if (o.expiry !== undefined) {
    const w: number[] = [];
    for (let n = o.expiry; ; n = Math.floor(n / 32)) { w.unshift(n % 32); if (n < 32) break; }
    tagged.push(...field(6, w));
  }
  if (o.payee) tagged.push(...field(19, bytesToWords(Buffer.from(o.payee, 'hex'))));
  const message = new Uint8Array([...new TextEncoder().encode(hrp), ...wordsToBytes(tagged, true)]);
  const sig = secp256k1.sign(message, o.key ?? TEST_NODE_KEY, { prehash: true, format: 'recovered' });
  const data = [...tagged, ...bytesToWords(Uint8Array.from([...sig.subarray(1), sig[0]!]))];
  const check = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (check >>> (5 * (5 - i))) & 31);
  return { invoice: `${hrp}1${[...data, ...checksum].map((w) => CHARSET[w]).join('')}`, preimage: preimage.toString('hex'), paymentHash };
}
