/**
 * What was paid in the last 24 hours, against the daily budget. Kept by the server only. A
 * payment counts from the moment it is reserved (before anything is sent) until 24 hours after
 * it finished. A split that may have been paid is unresolved: it counts until the owner says
 * what happened ("it went through": 24 hours more; "it didn't go through": given back). Only
 * what was certainly not paid is given back on its own. The amounts are tips: a wallet's network
 * fees are not counted.
 */
import { randomUUID } from 'node:crypto';
import type { PaymentState, StateStore, Unresolved } from './state.ts';

export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;

export class BudgetError extends Error {}

const counting = (s: PaymentState, now: number) => s.spends.filter((x) => x.doneAt === null || x.doneAt > now - BUDGET_WINDOW_MS);
const total = (s: PaymentState, now: number) => counting(s, now).reduce((a, x) => a + x.sats, 0) + s.unresolved.reduce((a, x) => a + x.sats, 0);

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
    return total(this.#state.get(), this.#now());
  }

  left(): number {
    return Math.max(0, this.cap() - this.spent());
  }

  unresolved(): Unresolved[] {
    return this.#state.get().unresolved;
  }

  /**
   * Take `sats` from the budget before paying, saved before this returns, or throw if it is over
   * the largest payment or what the budget has left. Returns the spend's id.
   */
  reserve(sats: number): string {
    if (!Number.isInteger(sats) || sats <= 0) throw new BudgetError('Nothing to pay');
    const id = randomUUID(), now = this.#now();
    this.#state.update((s) => {
      if (sats > s.maxPaymentSats) throw new BudgetError(`That is more than the largest payment allowed (${s.maxPaymentSats} sats, in Settings)`);
      s.spends = counting(s, now);
      const spent = total(s, now), cap = s.dailyBudgetSats ?? this.#defaultCap;
      if (spent + sats > cap) throw new BudgetError(`That would go over the daily budget (${Math.max(0, cap - spent)} sats left)`);
      s.spends.push({ id, sats, doneAt: null });
    });
    return id;
  }

  /**
   * The payment has finished: `unpaidSats` were certainly not paid and go back; `unknown` splits
   * are kept as unresolved; the rest (paid) counts for 24 hours from now.
   */
  finish(id: string, unpaidSats: number, unknown: Omit<Unresolved, 'id' | 'at'>[] = []): void {
    const now = this.#now();
    const unknownSats = unknown.reduce((a, u) => a + u.sats, 0);
    this.#state.update((s) => {
      const spend = s.spends.find((x) => x.id === id);
      if (spend) { spend.sats -= Math.min(spend.sats, Math.max(0, unpaidSats) + unknownSats); spend.doneAt = now; }
      s.unresolved.push(...unknown.map((u) => ({ ...u, id: randomUUID(), at: now })));
      s.spends = counting(s, now).filter((x) => x.sats > 0);
    });
  }

  /** The owner checked their wallet. Throws if there is no such unresolved split. */
  resolve(id: string, wentThrough: boolean): void {
    const now = this.#now();
    this.#state.update((s) => {
      const item = s.unresolved.find((u) => u.id === id);
      if (!item) throw new BudgetError('That was already settled');
      s.unresolved = s.unresolved.filter((u) => u !== item);
      // It went through: it counts like any payment, for 24 hours from now.
      if (wentThrough) s.spends.push({ id: randomUUID(), sats: item.sats, doneAt: now });
    });
  }
}
