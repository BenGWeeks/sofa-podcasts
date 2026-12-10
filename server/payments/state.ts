/**
 * Payment settings and what was paid, kept by the server (server/payments/wallet-file.ts), never
 * by the page: a cleared browser profile changes nothing here.
 */

/** One payment against the budget. */
export interface Spend {
  id: string;
  /** Paid, or may have been paid (sats that were certainly not paid are taken off). */
  sats: number;
  /** When it was finished, on the payment clock (server/payments/clock.ts); null while it is being paid. */
  doneAt: number | null;
}

export interface PaymentState {
  /** Off until switched on in Settings. */
  paymentsEnabled: boolean;
  /** null: the default (DAILY_BUDGET_SATS from .env, else 1000). */
  dailyBudgetSats: number | null;
  maxPaymentSats: number;
  /** Every payment that still counts: being paid, or finished in the last 24 hours. */
  spends: Spend[];
}

export const DEFAULT_STATE: PaymentState = {
  paymentsEnabled: false,
  dailyBudgetSats: null,
  maxPaymentSats: 500,
  spends: [],
};

export const MAX_DAILY_BUDGET = 1_000_000;

export interface StateStore {
  get(): PaymentState;
  /** Apply a change, saved before this returns. If `change` throws, or saving fails, nothing is changed. */
  update(change: (state: PaymentState) => void): PaymentState;
}

const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Only known fields with valid values: anything else in the file is dropped. Every spend is kept. */
export function sanitise(raw: unknown): PaymentState {
  const s: PaymentState = { ...DEFAULT_STATE, spends: [] };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  s.paymentsEnabled = r.paymentsEnabled === true;
  if (whole(r.dailyBudgetSats, 0, MAX_DAILY_BUDGET)) s.dailyBudgetSats = r.dailyBudgetSats;
  if (whole(r.maxPaymentSats, 1, MAX_DAILY_BUDGET)) s.maxPaymentSats = r.maxPaymentSats;
  if (Array.isArray(r.spends)) {
    s.spends = r.spends.filter((x): x is Spend => !!x && typeof x === 'object' && typeof (x as Spend).id === 'string' && (x as Spend).id.length <= 64
      && whole((x as Spend).sats, 1, MAX_DAILY_BUDGET) && ((x as Spend).doneAt === null || Number.isFinite((x as Spend).doneAt)))
      .map(({ id, sats, doneAt }) => ({ id, sats, doneAt }));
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
