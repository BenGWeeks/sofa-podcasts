/**
 * Payment settings and what was paid, kept by the server (server/payments/wallet-file.ts), never
 * by the page: a cleared browser profile changes nothing here.
 */

/**
 * Where one split of a boost is. Saved before each step, so a restart knows exactly what was
 * sent: `planned` was never published (given back), `sending` may have gone (unresolved).
 */
export type SplitStatus = 'planned' | 'sending' | 'paid' | 'unpaid' | 'unknown';

export interface SplitRecord {
  name: string;
  address: string;
  /** A shared node's account (the routing record's value), or null. */
  account: string | null;
  sats: number;
  /** The invoice's payment hash, or this keysend split's own id. */
  ref: string;
  status: SplitStatus;
  /** When it ended (or the owner settled it), on the payment clock (server/payments/clock.ts). */
  at: number | null;
}

/** One boost from the wallet: every split, written down before any of it is sent. */
export interface Attempt {
  id: string;
  /** Which episode, as a hash (the feed's address, which can hold a private token, is not kept). */
  episodeKey: string;
  title: string;
  startedAt: number;
  /** When the server finished with it; null while it is being paid. */
  doneAt: number | null;
  splits: SplitRecord[];
}

export interface PaymentState {
  /** Off until switched on in Settings. */
  paymentsEnabled: boolean;
  /** null: the default (DAILY_BUDGET_SATS from .env, else 1000). */
  dailyBudgetSats: number | null;
  maxPaymentSats: number;
  /** Every boost that still counts or is still recent (the last 24 hours), or still unresolved. */
  attempts: Attempt[];
}

export const DEFAULT_STATE: PaymentState = {
  paymentsEnabled: false,
  dailyBudgetSats: null,
  maxPaymentSats: 500,
  attempts: [],
};

export const MAX_DAILY_BUDGET = 1_000_000;

export interface StateStore {
  get(): PaymentState;
  /** Apply a change, saved before this returns. If `change` throws, or saving fails, nothing is changed. */
  update(change: (state: PaymentState) => void): PaymentState;
}

export class LedgerError extends Error {}

const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const exactKeys = (o: unknown, keys: string[]): o is Record<string, unknown> =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => k in o);
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const SPLIT_STATUSES: SplitStatus[] = ['planned', 'sending', 'paid', 'unpaid', 'unknown'];

/**
 * The saved settings and ledger, exactly as this version writes them, or a LedgerError: an
 * unknown field, a missing one or a bad value means the file is not understood, and payments
 * stop (fail closed) rather than start from an emptied ledger. There is nothing older to read:
 * no earlier ledger was ever deployed (payments were always locked off), so nothing is migrated.
 */
export function parseState(raw: unknown): PaymentState {
  if (!exactKeys(raw, ['paymentsEnabled', 'dailyBudgetSats', 'maxPaymentSats', 'attempts'])) throw new LedgerError('Unknown payment settings');
  const r = raw;
  if (typeof r.paymentsEnabled !== 'boolean' || !(r.dailyBudgetSats === null || whole(r.dailyBudgetSats, 0, MAX_DAILY_BUDGET)) || !whole(r.maxPaymentSats, 1, MAX_DAILY_BUDGET)) throw new LedgerError('Unknown payment settings');
  if (!Array.isArray(r.attempts) || r.attempts.length > 200_000) throw new LedgerError('Unknown payment ledger');
  const bad = () => new LedgerError('Unknown payment ledger');
  const attempts = r.attempts.map((x): Attempt => {
    if (!exactKeys(x, ['id', 'episodeKey', 'title', 'startedAt', 'doneAt', 'splits']) || !text(x.id, 64) || !text(x.episodeKey, 64) || !text(x.title, 300)) throw bad();
    if (!Number.isFinite(x.startedAt) || !(x.doneAt === null || Number.isFinite(x.doneAt)) || !Array.isArray(x.splits) || x.splits.length > 64) throw bad();
    const splits = x.splits.map((y): SplitRecord => {
      if (!exactKeys(y, ['name', 'address', 'account', 'sats', 'ref', 'status', 'at']) || !text(y.name, 200) || !text(y.address, 300) || !(y.account === null || text(y.account, 256))) throw bad();
      if (!whole(y.sats, 1, MAX_DAILY_BUDGET) || !text(y.ref, 128) || !SPLIT_STATUSES.includes(y.status as SplitStatus) || !(y.at === null || Number.isFinite(y.at))) throw bad();
      return { name: y.name, address: y.address, account: y.account as string | null, sats: y.sats, ref: y.ref, status: y.status as SplitStatus, at: y.at as number | null };
    });
    return { id: x.id, episodeKey: x.episodeKey, title: x.title, startedAt: x.startedAt as number, doneAt: x.doneAt as number | null, splits };
  });
  return { paymentsEnabled: r.paymentsEnabled, dailyBudgetSats: r.dailyBudgetSats as number | null, maxPaymentSats: r.maxPaymentSats, attempts };
}

/** Known fields only, with defaults for anything left out (in-memory stores, tests). Saved files are read with parseState. */
export function sanitise(raw: unknown): PaymentState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const known = Object.fromEntries(Object.keys(DEFAULT_STATE).filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
  return parseState({ ...structuredClone(DEFAULT_STATE), ...known });
}

export function memoryStateStore(initial: Partial<PaymentState> = {}): StateStore {
  let state = sanitise(initial);
  return {
    get: () => structuredClone(state),
    update(change) {
      const next = structuredClone(state);
      change(next);
      state = parseState(next);
      return structuredClone(state);
    },
  };
}
