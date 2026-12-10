/** A made-up BOLT 11 invoice (no real node, no valid signature): only for reading its amount and expiry. */
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const words = (n: number, length: number) => Array.from({ length }, (_, i) => Math.floor(n / 32 ** (length - 1 - i)) % 32);

/** `amount`: BOLT 11's amount part ('1u' = 100 sats). `timestamp` in seconds. */
export function fakeInvoice(amount: string, timestamp: number, expirySeconds?: number): string {
  const data = [...words(timestamp, 7), 1, ...words(52, 2), ...Array<number>(52).fill(3)]; // p: the payment hash
  if (expirySeconds !== undefined) { const e = words(expirySeconds, 3); data.push(6, ...words(e.length, 2), ...e); }
  data.push(...Array<number>(104 + 6).fill(0)); // signature and checksum (not checked)
  return `lnbc${amount}1${data.map((w) => CHARSET[w]).join('')}`;
}
