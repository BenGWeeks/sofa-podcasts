/**
 * BOLT 11 invoices, decoded in full before one is shown or paid: the bech32 checksum, the amount,
 * the timestamp and expiry, the payment hash, the description hash and the signature (the payee
 * key is recovered from it, and must match the `n` field if there is one). Anything that does not
 * decode is refused; nothing here pays.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';

export class InvoiceError extends Error {}

export interface DecodedInvoice {
  /** null: no amount in the invoice. */
  amountMsats: number | null;
  /** Seconds. */
  timestamp: number;
  /** The `x` field, in seconds; null when the invoice has none. */
  expirySeconds: number | null;
  /** Hex. */
  paymentHash: string;
  descriptionHash: string | null;
  /** The node that signed it (hex, compressed). */
  payee: string;
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const HRP = /^ln(bcrt|bc|tbs|tb|sb)(?:(\d+)([munp]?))?$/;
const MSATS_PER_BTC = 100_000_000_000n;
const DIVISOR: Record<string, bigint> = { '': 1n, m: 1_000n, u: 1_000_000n, n: 1_000_000_000n, p: 1_000_000_000_000n };
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const SIGNATURE_WORDS = 104;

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

/** 5-bit words to bytes; `pad`: keep a last partial byte (for the signed message). */
export function wordsToBytes(words: number[], pad: boolean): Uint8Array {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xffff;
    bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return Uint8Array.from(out);
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const number = (words: number[]) => words.reduce((a, w) => a * 32 + w, 0);

function amountOf(hrp: string): number | null {
  const m = HRP.exec(hrp);
  if (!m) throw new InvoiceError('Not a Lightning invoice');
  if (m[2] === '' || m[2] === undefined) return null;
  const scaled = BigInt(m[2]) * MSATS_PER_BTC, divisor = DIVISOR[m[3]!]!;
  if (scaled % divisor !== 0n) throw new InvoiceError('The invoice has a part of a millisatoshi');
  const msats = scaled / divisor;
  if (msats > BigInt(Number.MAX_SAFE_INTEGER)) throw new InvoiceError('The invoice amount is too large');
  return Number(msats);
}

export function decodeInvoice(raw: string): DecodedInvoice {
  if (typeof raw !== 'string' || raw.length > 4096) throw new InvoiceError('Not a Lightning invoice');
  const trimmed = raw.trim().replace(/^lightning:/i, '');
  if (trimmed !== trimmed.toLowerCase() && trimmed !== trimmed.toUpperCase()) throw new InvoiceError('Not a Lightning invoice');
  const text = trimmed.toLowerCase();
  const sep = text.lastIndexOf('1');
  if (sep < 4) throw new InvoiceError('Not a Lightning invoice');
  const hrp = text.slice(0, sep);
  const words: number[] = [];
  for (const c of text.slice(sep + 1)) {
    const w = CHARSET.indexOf(c);
    if (w < 0) throw new InvoiceError('Not a Lightning invoice');
    words.push(w);
  }
  if (words.length < 7 + SIGNATURE_WORDS + 6 || polymod([...hrpExpand(hrp), ...words]) !== 1) throw new InvoiceError('The invoice is damaged (its checksum is wrong)');
  const amountMsats = amountOf(hrp);
  const data = words.slice(0, -6);
  const tagged = data.slice(0, -SIGNATURE_WORDS);
  const sigBytes = wordsToBytes(data.slice(-SIGNATURE_WORDS), false);
  const timestamp = number(tagged.slice(0, 7));
  let paymentHash: string | null = null, descriptionHash: string | null = null, expirySeconds: number | null = null, payeeField: string | null = null;
  for (let i = 7; i < tagged.length;) {
    if (i + 3 > tagged.length) throw new InvoiceError('The invoice is damaged');
    const type = tagged[i]!, length = number(tagged.slice(i + 1, i + 3));
    const field = tagged.slice(i + 3, i + 3 + length);
    if (field.length !== length) throw new InvoiceError('The invoice is damaged');
    i += 3 + length;
    if (type === 1 && length === 52) {
      if (paymentHash !== null) throw new InvoiceError('The invoice has two payment hashes');
      paymentHash = hex(wordsToBytes(field, false).subarray(0, 32));
    } else if (type === 23 && length === 52) {
      if (descriptionHash !== null) throw new InvoiceError('The invoice has two description hashes');
      descriptionHash = hex(wordsToBytes(field, false).subarray(0, 32));
    } else if (type === 6) {
      if (expirySeconds !== null || length > 10) throw new InvoiceError('The invoice has a bad expiry');
      expirySeconds = number(field);
    } else if (type === 19 && length === 53) {
      payeeField = hex(wordsToBytes(field, false).subarray(0, 33));
    }
  }
  if (!paymentHash) throw new InvoiceError('The invoice has no payment hash');
  // The signature: r and s, then the recovery id. It signs the human-readable part and the fields.
  if (sigBytes.length !== 65 || sigBytes[64]! > 3) throw new InvoiceError('The invoice has a bad signature');
  const message = new Uint8Array([...new TextEncoder().encode(hrp), ...wordsToBytes(tagged, true)]);
  let payee: string;
  try {
    const recovered = Uint8Array.from([sigBytes[64]!, ...sigBytes.subarray(0, 64)]);
    payee = hex(secp256k1.recoverPublicKey(recovered, message, { prehash: true }));
  } catch { throw new InvoiceError('The invoice has a bad signature'); }
  if (payeeField && payeeField !== payee) throw new InvoiceError('The invoice was not signed by its payee');
  return { amountMsats, timestamp, expirySeconds, paymentHash, descriptionHash, payee };
}

/** The invoice's amount in millisatoshis, or null if it has none or does not decode. */
export function invoiceAmountMsats(invoice: string): number | null {
  try { return decodeInvoice(invoice).amountMsats; } catch { return null; }
}
