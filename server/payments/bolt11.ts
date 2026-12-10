/**
 * Just enough of BOLT 11 to check an invoice's amount before paying it: the amount lives in the
 * human-readable part (e.g. "lnbc2500u1..." is 2500 micro-BTC). We never pay an invoice whose
 * amount differs from what we asked for, or one with no amount.
 */
const HRP = /^ln(bc|tb|bcrt|tbs|sb)(\d+)([munp]?)$/;
const MSATS_PER_BTC = 100_000_000_000n;
const DIVISOR: Record<string, bigint> = { '': 1n, m: 1_000n, u: 1_000_000n, n: 1_000_000_000n, p: 1_000_000_000_000n };

/** The invoice's amount in millisatoshis, or null if it has none or is malformed. */
export function invoiceAmountMsats(invoice: string): number | null {
  const text = invoice.trim().toLowerCase().replace(/^lightning:/, '');
  const sep = text.lastIndexOf('1');
  if (sep < 4 || text.length > 4096) return null;
  const m = HRP.exec(text.slice(0, sep));
  if (!m) return null;
  const amount = BigInt(m[2]!);
  const divisor = DIVISOR[m[3]!]!;
  const scaled = amount * MSATS_PER_BTC;
  if (scaled % divisor !== 0n) return null;
  const msats = scaled / divisor;
  return msats > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(msats);
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/**
 * When the invoice expires (ms), from its timestamp and its expiry field (an hour when it has
 * none), or null if it can't be read. Only read to hide the code in time: nothing is paid here.
 */
export function invoiceExpiresAt(invoice: string): number | null {
  const text = invoice.trim().toLowerCase().replace(/^lightning:/, '');
  const sep = text.lastIndexOf('1');
  if (sep < 4 || text.length > 4096) return null;
  const words: number[] = [];
  for (const c of text.slice(sep + 1)) {
    const w = CHARSET.indexOf(c);
    if (w < 0) return null;
    words.push(w);
  }
  const data = words.slice(0, -6 - 104); // without the checksum and the signature
  const read = (from: number, n: number) => data.slice(from, from + n).reduce((a, w) => a * 32 + w, 0);
  if (data.length < 7) return null;
  const timestamp = read(0, 7);
  let expiry = 3600;
  for (let i = 7; i + 3 <= data.length;) {
    const type = data[i]!, length = read(i + 1, 2);
    if (type === 6 && length > 0 && length <= 7) expiry = read(i + 3, length);
    i += 3 + length;
  }
  return (timestamp + expiry) * 1000;
}
