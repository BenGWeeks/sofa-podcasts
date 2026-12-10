/**
 * Payment settings and today's spending, kept in this app's own browser profile (localStorage).
 * The wallet connection entered on the Settings screen lives here too: it is read only by
 * payments/wallet-source.ts, never logged, never put in a URL and never shown again.
 */

export interface PaymentState {
  /** Off until the user switches payments on in Settings. */
  paymentsEnabled: boolean;
  /** null: use the default (DAILY_BUDGET_SATS from .env, else 1000). */
  dailyBudgetSats: number | null;
  satsPerMinute: number;
  streamingShows: string[];
  /** A wallet connection entered on the Settings screen (overrides NWC_URL from .env). */
  nwcUrl?: string;
  ledger: { day: string; spentSats: number };
}

export const DEFAULT_STATE: PaymentState = {
  paymentsEnabled: false,
  dailyBudgetSats: null,
  satsPerMinute: 10,
  streamingShows: [],
  ledger: { day: '', spentSats: 0 },
};

export const MAX_DAILY_BUDGET = 1_000_000;

export interface StateStore {
  get(): PaymentState;
  /** Apply a change. If `change` throws, nothing is changed. */
  update(change: (state: PaymentState) => void): PaymentState;
}

export function sanitise(raw: unknown): PaymentState {
  const s: PaymentState = { ...DEFAULT_STATE, streamingShows: [], ledger: { ...DEFAULT_STATE.ledger } };
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Record<string, unknown>;
  s.paymentsEnabled = r.paymentsEnabled === true;
  if (typeof r.dailyBudgetSats === 'number' && Number.isInteger(r.dailyBudgetSats) && r.dailyBudgetSats >= 0 && r.dailyBudgetSats <= MAX_DAILY_BUDGET) s.dailyBudgetSats = r.dailyBudgetSats;
  if (typeof r.satsPerMinute === 'number' && Number.isInteger(r.satsPerMinute) && r.satsPerMinute >= 1 && r.satsPerMinute <= 1000) s.satsPerMinute = r.satsPerMinute;
  if (Array.isArray(r.streamingShows)) s.streamingShows = r.streamingShows.filter((k): k is string => typeof k === 'string' && k.length <= 2048 && /^https?:\/\//i.test(k) && !/walletconnect/i.test(k)).slice(0, 500);
  if (typeof r.nwcUrl === 'string' && r.nwcUrl.length <= 2048) s.nwcUrl = r.nwcUrl;
  const l = r.ledger as Record<string, unknown> | undefined;
  if (l && typeof l.day === 'string' && /^(\d{4}-\d{2}-\d{2})?$/.test(l.day) && typeof l.spentSats === 'number' && Number.isFinite(l.spentSats) && l.spentSats >= 0) s.ledger = { day: l.day, spentSats: Math.floor(l.spentSats) };
  return s;
}

/** Minimal Storage (localStorage, or a fake in tests). */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const STORAGE_KEY = 'sofa-podcasts:payments';

export function storageStateStore(storage: StorageLike, key = STORAGE_KEY): StateStore {
  const read = (): PaymentState => {
    try { return sanitise(JSON.parse(storage.getItem(key) ?? 'null')); } catch { return sanitise(null); }
  };
  return {
    // Read through every time, so two windows of the app share one ledger.
    get: read,
    update(change) {
      const next = read();
      change(next);
      const clean = sanitise(next);
      storage.setItem(key, JSON.stringify(clean));
      return structuredClone(clean);
    },
  };
}

/** Delete a wallet connection saved by an earlier version, wherever in the settings it is: only known, valid ones stay. */
export function forgetSavedWallet(storage: StorageLike & Pick<Storage, 'removeItem'>, key = STORAGE_KEY): void {
  const raw = storage.getItem(key);
  if (raw === null) return;
  let rest: PaymentState;
  try { rest = sanitise(JSON.parse(raw)); } catch { storage.removeItem(key); return; }
  delete rest.nwcUrl;
  const clean = JSON.stringify(rest);
  if (clean !== raw) storage.setItem(key, clean);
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
