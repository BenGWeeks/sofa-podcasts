/** What was paid in the last 24 hours, against the daily budget. Kept by the server only. */
import type { StateStore } from './state.ts';

export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;

export class BudgetError extends Error {}

export class Budget {
  #state: StateStore;
  #defaultCap: number;
  #now: () => number;

  constructor(state: StateStore, defaultCap: number, now: () => number) {
    this.#state = state;
    this.#defaultCap = defaultCap;
    this.#now = now;
  }

  cap(): number {
    return this.#state.get().dailyBudgetSats ?? this.#defaultCap;
  }

  spent(): number {
    const since = this.#now() - BUDGET_WINDOW_MS;
    return this.#state.get().spends.filter((s) => s.at > since).reduce((a, s) => a + s.sats, 0);
  }

  left(): number {
    return Math.max(0, this.cap() - this.spent());
  }

  /**
   * Take `sats` from the budget before paying, saved before this returns, or throw if it would go
   * over the budget or the largest single payment. Returns what `refund` needs.
   */
  reserve(sats: number): number {
    if (!Number.isInteger(sats) || sats <= 0) throw new BudgetError('Nothing to pay');
    const at = this.#now(), since = at - BUDGET_WINDOW_MS;
    this.#state.update((s) => {
      if (sats > s.maxPaymentSats) throw new BudgetError(`That is more than the largest payment allowed (${s.maxPaymentSats} sats, in Settings)`);
      s.spends = s.spends.filter((x) => x.at > since);
      const spent = s.spends.reduce((a, x) => a + x.sats, 0), cap = s.dailyBudgetSats ?? this.#defaultCap;
      if (spent + sats > cap) throw new BudgetError(`That would go over the daily budget (${Math.max(0, cap - spent)} sats left)`);
      s.spends.push({ at, sats });
    });
    return at;
  }

  /** Give back what a payment certainly did not spend. */
  refund(at: number, sats: number): void {
    if (sats <= 0) return;
    this.#state.update((s) => {
      const spend = s.spends.find((x) => x.at === at);
      if (spend) spend.sats -= Math.min(spend.sats, sats);
      s.spends = s.spends.filter((x) => x.sats > 0);
    });
  }
}
