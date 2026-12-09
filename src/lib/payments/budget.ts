/** Today's spending against the daily cap. "Today" is the TV PC's local calendar day. */
import type { StateStore } from './state.ts';

export function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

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

  spentToday(): number {
    const { ledger } = this.#state.get();
    return ledger.day === localDay(this.#now()) ? ledger.spentSats : 0;
  }

  left(): number {
    return Math.max(0, this.cap() - this.spentToday());
  }

  /** Take `sats` from today's budget before paying, or throw if it would go over the cap. */
  reserve(sats: number): void {
    if (!Number.isInteger(sats) || sats <= 0) throw new BudgetError('Nothing to pay');
    const day = localDay(this.#now());
    this.#state.update((s) => {
      const spent = s.ledger.day === day ? s.ledger.spentSats : 0;
      const cap = s.dailyBudgetSats ?? this.#defaultCap;
      if (spent + sats > cap) throw new BudgetError(`That would go over today's budget (${Math.max(0, cap - spent)} sats left)`);
      s.ledger = { day, spentSats: spent + sats };
    });
  }

  /** Give back what a payment certainly did not spend. */
  refund(sats: number): void {
    if (sats <= 0) return;
    const day = localDay(this.#now());
    this.#state.update((s) => {
      if (s.ledger.day === day) s.ledger.spentSats = Math.max(0, s.ledger.spentSats - sats);
    });
  }
}
