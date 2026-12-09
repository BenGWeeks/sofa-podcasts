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
