/**
 * Podcasting 2.0 value-for-value: the `<podcast:value>` block and how a payment is split
 * between its recipients. The payment service (payments/service.ts) re-checks every block
 * with `cleanValueBlock` before paying anything.
 *
 * Spec: https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/tags/value.md
 */

export type RecipientType = 'node' | 'lnaddress';

export interface ValueRecipient {
  name: string;
  type: RecipientType;
  /** A node's public key (66 hex, for keysend) or a Lightning address (user@domain). */
  address: string;
  /** Shares, or a percentage when `fee` is true. */
  split: number;
  fee: boolean;
  /** Optional keysend TLV record to route the payment inside a shared node (e.g. 696969). */
  customKey?: string;
  customValue?: string;
}

/**
 * The version of how value blocks are read from a feed. Saved with each block (the library keeps
 * episodes, the queue and history in the browser), so a block read by an older version, which
 * could drop a keysend recipient's routing record, is known and read again before paying.
 */
export const VALUE_FORMAT = 2;

export interface ValueBlock {
  type: 'lightning';
  method: string;
  /** VALUE_FORMAT when read by this version; missing on blocks saved by an older one. */
  format?: number;
  /**
   * An episode's own block that has no recipient that can be paid (a node with half a routing
   * record, say). Kept, with no recipients, so it is never mistaken for "no episode block" and
   * the show's recipients are never paid instead: nothing is paid for that episode.
   */
  unusable?: true;
  /** Suggested amount per minute, in BTC (as the spec has it). */
  suggested?: number;
  recipients: ValueRecipient[];
}

export interface SplitPayment {
  recipient: ValueRecipient;
  sats: number;
}

export const MAX_RECIPIENTS = 25;
const NODE_PUBKEY = /^0[23][0-9a-f]{64}$/;
const LN_ADDRESS = /^[a-z0-9._+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** A custom keysend record type, written exactly: a whole number with no sign, spaces or leading zeros. */
const CUSTOM_KEY = /^[1-9]\d{0,15}$/;
/** Record types this app writes itself, or that mean something else: never a routing record. */
const RESERVED_KEYS = new Set([7629169, 5482373484]);

/**
 * A shared node's routing record (customKey/customValue): routes the payment to one account on
 * that node. Exact or nothing: 'none' when there is none, null when there is one but it is
 * incomplete, unsupported or not written exactly (then the recipient is not paid at all, rather
 * than paid untagged into whichever account the node chooses).
 */
function customRecord(r: Record<string, unknown>): { customKey: string; customValue: string } | 'none' | null {
  const key = r.customKey, value = r.customValue;
  if ((key === undefined || key === null) && (value === undefined || value === null)) return 'none';
  if (typeof key !== 'string' || typeof value !== 'string') return null;
  if (!CUSTOM_KEY.test(key) || Number(key) < 65536 || !Number.isSafeInteger(Number(key)) || RESERVED_KEYS.has(Number(key))) return null;
  if (!value || value.length > 256 || value !== value.trim() || /\p{Cc}/u.test(value)) return null;
  return { customKey: key, customValue: value };
}

export function isNodePubkey(value: string): boolean {
  return NODE_PUBKEY.test(value);
}

export function isLightningAddress(value: string): boolean {
  return value.length <= 254 && LN_ADDRESS.test(value);
}

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\p{Cc}/gu, '').trim().slice(0, 80) : '';
}

/**
 * Check and normalise one recipient. Returns null for anything that cannot be paid: an
 * unknown type, a malformed address, a split that is not a positive number, or a routing record
 * that is incomplete, unsupported (on a Lightning address) or not exact.
 */
export function cleanRecipient(input: unknown): ValueRecipient | null {
  if (!input || typeof input !== 'object') return null;
  const r = input as Record<string, unknown>;
  const type = r.type === 'node' || r.type === 'lnaddress' ? r.type : null;
  if (!type) return null;
  const address = typeof r.address === 'string' ? r.address.trim().toLowerCase() : '';
  if (type === 'node' ? !isNodePubkey(address) : !isLightningAddress(address)) return null;
  const split = typeof r.split === 'number' ? r.split : Number(r.split);
  if (!Number.isFinite(split) || split <= 0 || split > 1_000_000) return null;
  const out: ValueRecipient = { name: cleanName(r.name) || 'Recipient', type, address, split, fee: r.fee === true || r.fee === 'true' };
  const record = customRecord(r);
  if (record === null) return null;
  if (record !== 'none') {
    if (type !== 'node') return null; // a Lightning address can't carry one
    out.customKey = record.customKey;
    out.customValue = record.customValue;
  }
  return out;
}

/** Check a whole value block (from a feed, or from the browser on its way to the server). */
export function cleanValueBlock(input: unknown): ValueBlock | null {
  if (!input || typeof input !== 'object') return null;
  const v = input as Record<string, unknown>;
  if (String(v.type ?? '').toLowerCase() !== 'lightning') return null;
  if (!Array.isArray(v.recipients)) return null;
  const recipients = v.recipients.slice(0, MAX_RECIPIENTS).map(cleanRecipient).filter((r): r is ValueRecipient => r !== null);
  if (!recipients.length) return null;
  const suggested = Number(v.suggested);
  const block: ValueBlock = { type: 'lightning', method: cleanName(v.method).toLowerCase() || 'keysend', recipients };
  if (v.format === VALUE_FORMAT) block.format = VALUE_FORMAT;
  if (Number.isFinite(suggested) && suggested > 0 && suggested < 1) block.suggested = suggested;
  return block;
}

/**
 * Split `totalSats` between the recipients, as the spec describes: fee recipients first take
 * their split as a percentage of the total; what is left is shared between the others in
 * proportion to their splits. Each share is rounded down to whole sats, and a recipient whose
 * share rounds to nothing is left out, so the sum never exceeds the total.
 */
export function computeSplits(totalSats: number, recipients: ValueRecipient[]): SplitPayment[] {
  if (!Number.isInteger(totalSats) || totalSats <= 0) return [];
  const fees = recipients.filter((r) => r.fee);
  const shares = recipients.filter((r) => !r.fee);
  const feeAmounts = fees.map((r) => Math.floor((totalSats * Math.min(r.split, 100)) / 100));
  let feeTotal = feeAmounts.reduce((a, b) => a + b, 0);
  // Fees can never leave nothing for the podcasters themselves.
  if (feeTotal > totalSats || (feeTotal === totalSats && shares.length)) {
    feeAmounts.fill(0);
    feeTotal = 0;
  }
  const remaining = totalSats - feeTotal;
  const shareSum = shares.reduce((a, r) => a + r.split, 0);
  const out: SplitPayment[] = [];
  fees.forEach((recipient, i) => out.push({ recipient, sats: feeAmounts[i]! }));
  for (const recipient of shares) out.push({ recipient, sats: shareSum > 0 ? Math.floor((remaining * recipient.split) / shareSum) : 0 });
  return out.filter((p) => p.sats >= 1);
}

/** The block that applies to an episode: its own if it has one, else the show's. */
export const UNUSABLE_MESSAGE = 'This episode’s payment details can’t be used';

/** An episode's own block that says who to pay, but none of whom can be paid. */
export function unusableValue(method: string): ValueBlock {
  return { type: 'lightning', method, recipients: [], unusable: true, format: VALUE_FORMAT };
}

/** Is this (from the page, or a feed) an episode block that can't be used? Then nothing is paid. */
export function isUnusable(input: unknown): boolean {
  return !!input && typeof input === 'object' && (input as { unusable?: unknown }).unusable === true;
}

/** Read by an older version, with a keysend recipient: read the feed again before paying from a wallet. */
export function needsFreshParse(value: ValueBlock | undefined): boolean {
  return !!value && value.format !== VALUE_FORMAT && value.recipients.some((r) => r.type === 'node');
}

/**
 * The episode's own block if it has one (even an unusable one: then nothing is paid), else the
 * show's.
 */
export function effectiveValue(show: ValueBlock | undefined, episode: ValueBlock | undefined): ValueBlock | undefined {
  return episode ?? show;
}

/**
 * Who a boost paid by QR code goes to: a code pays one recipient, so the Lightning address with
 * the largest split (not a fee, which is an app's cut). null: none of them has a Lightning
 * address, so only a connected wallet (keysend) can pay this show.
 */
export function qrRecipient(block: ValueBlock | undefined): ValueRecipient | null {
  let best: ValueRecipient | null = null;
  for (const r of block?.recipients ?? []) if (r.type === 'lnaddress' && !r.fee && (!best || r.split > best.split)) best = r;
  return best;
}
