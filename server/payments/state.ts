/**
 * Payment settings and what was paid, kept by the server (server/payments/wallet-file.ts), never
 * by the page: a cleared browser profile changes nothing here.
 */

/** One payment against the budget. */
export interface Spend {
  id: string;
  /** Paid, or being paid (sats that were certainly not paid, or are unresolved, are taken off). */
  sats: number;
  /** When it was finished, on the payment clock (server/payments/clock.ts); null while it is being paid. */
  doneAt: number | null;
}

/**
 * A split that may or may not have been paid (the wallet didn't say, or the server stopped while
 * paying). It counts against the budget until the owner says what happened.
 */
export interface Unresolved {
  id: string;
  name: string;
  address: string;
  sats: number;
  /** When it happened, on the payment clock. */
  at: number;
}

export interface PaymentState {
  /** Off until switched on in Settings. */
  paymentsEnabled: boolean;
  /** null: the default (DAILY_BUDGET_SATS from .env, else 1000). */
  dailyBudgetSats: number | null;
  maxPaymentSats: number;
  /** Every payment that still counts: being paid, or finished in the last 24 hours. */
  spends: Spend[];
  unresolved: Unresolved[];
}

export const DEFAULT_STATE: PaymentState = {
  paymentsEnabled: false,
  dailyBudgetSats: null,
  maxPaymentSats: 500,
  spends: [],
  unresolved: [],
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

/**
 * The saved settings and ledger, exactly as this version writes them, or a LedgerError: an
 * unknown field, a missing one or a bad value means the file is not understood, and payments
 * stop (fail closed) rather than start from an emptied ledger. There is nothing older to read:
 * no earlier ledger was ever deployed (payments were always locked off), so nothing is migrated.
 */
export function parseState(raw: unknown): PaymentState {
  if (!exactKeys(raw, ['paymentsEnabled', 'dailyBudgetSats', 'maxPaymentSats', 'spends', 'unresolved'])) throw new LedgerError('Unknown payment settings');
  const r = raw;
  if (typeof r.paymentsEnabled !== 'boolean' || !(r.dailyBudgetSats === null || whole(r.dailyBudgetSats, 0, MAX_DAILY_BUDGET)) || !whole(r.maxPaymentSats, 1, MAX_DAILY_BUDGET)) throw new LedgerError('Unknown payment settings');
  if (!Array.isArray(r.spends) || !Array.isArray(r.unresolved)) throw new LedgerError('Unknown payment ledger');
  const spends = r.spends.map((x): Spend => {
    if (!exactKeys(x, ['id', 'sats', 'doneAt']) || !text(x.id, 64) || !whole(x.sats, 0, MAX_DAILY_BUDGET) || !(x.doneAt === null || Number.isFinite(x.doneAt))) throw new LedgerError('Unknown payment ledger');
    return { id: x.id, sats: x.sats, doneAt: x.doneAt as number | null };
  });
  const unresolved = r.unresolved.map((x): Unresolved => {
    if (!exactKeys(x, ['id', 'name', 'address', 'sats', 'at']) || !text(x.id, 64) || !text(x.name, 200) || !text(x.address, 300) || !whole(x.sats, 1, MAX_DAILY_BUDGET) || !Number.isFinite(x.at)) throw new LedgerError('Unknown payment ledger');
    return { id: x.id, name: x.name, address: x.address, sats: x.sats, at: x.at as number };
  });
  return { paymentsEnabled: r.paymentsEnabled, dailyBudgetSats: r.dailyBudgetSats as number | null, maxPaymentSats: r.maxPaymentSats, spends, unresolved };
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
