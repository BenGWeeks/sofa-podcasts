/**
 * Payment settings and what was paid, kept by the server (server/payments/wallet-file.ts), never
 * by the page: a cleared browser profile changes nothing here.
 */

export interface Spend {
  /** When, on the payment clock (server/payments/clock.ts). */
  at: number;
  sats: number;
}

export interface PaymentState {
  /** Off until switched on in Settings. */
  paymentsEnabled: boolean;
  /** null: the default (DAILY_BUDGET_SATS from .env, else 1000). */
  dailyBudgetSats: number | null;
  maxPaymentSats: number;
  satsPerMinute: number;
  streamingShows: string[];
  /** The last 24 hours' payments. */
  spends: Spend[];
}

export const DEFAULT_STATE: PaymentState = {
  paymentsEnabled: false,
  dailyBudgetSats: null,
  maxPaymentSats: 500,
  satsPerMinute: 10,
  streamingShows: [],
  spends: [],
};

export const MAX_DAILY_BUDGET = 1_000_000;
const MAX_SPENDS = 10_000;

export interface StateStore {
  get(): PaymentState;
  /** Apply a change, saved before this returns. If `change` throws, or saving fails, nothing is changed. */
  update(change: (state: PaymentState) => void): PaymentState;
}

const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Only known fields with valid values: anything else in the file is dropped. */
export function sanitise(raw: unknown): PaymentState {
  const s: PaymentState = { ...DEFAULT_STATE, streamingShows: [], spends: [] };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  s.paymentsEnabled = r.paymentsEnabled === true;
  if (whole(r.dailyBudgetSats, 0, MAX_DAILY_BUDGET)) s.dailyBudgetSats = r.dailyBudgetSats;
  if (whole(r.maxPaymentSats, 1, MAX_DAILY_BUDGET)) s.maxPaymentSats = r.maxPaymentSats;
  if (whole(r.satsPerMinute, 1, 1000)) s.satsPerMinute = r.satsPerMinute;
  if (Array.isArray(r.streamingShows)) s.streamingShows = r.streamingShows.filter((k): k is string => typeof k === 'string' && k.length <= 2048 && /^https?:\/\//i.test(k)).slice(0, 500);
  if (Array.isArray(r.spends)) {
    s.spends = r.spends.filter((x): x is Spend => !!x && typeof x === 'object' && Number.isFinite((x as Spend).at) && whole((x as Spend).sats, 1, MAX_DAILY_BUDGET))
      .map(({ at, sats }) => ({ at, sats })).slice(-MAX_SPENDS);
  }
  return s;
}

export function memoryStateStore(initial: Partial<PaymentState> = {}): StateStore {
  let state = sanitise({ ...DEFAULT_STATE, ...initial });
  return {
    get: () => structuredClone(state),
    update(change) {
      const next = structuredClone(state);
      change(next);
      state = sanitise(next);
      return structuredClone(state);
    },
  };
}
