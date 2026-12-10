/**
 * What was paid in the last 24 hours, against the daily budget. Kept by the server only.
 *
 * Each boost from the wallet is an attempt, written down with every split (who, how much, the
 * invoice's payment hash or the split's own id) before anything is sent. Each split is marked
 * `sending` (saved) right before it is published, and its outcome is saved as it arrives. So
 * after a restart, or a save that failed, exactly the splits that may have gone are unresolved,
 * by recipient; splits never sent are given back; paid ones stay paid.
 *
 * What counts: a split being paid (planned or sending) or unknown counts until it ends or the
 * owner settles it; a paid one counts for 24 hours from when it was paid (or from when the owner
 * said it went through); an unpaid one (certainly not paid) doesn't count. The amounts are tips:
 * a wallet's network fees are not counted.
 */
import { randomUUID } from 'node:crypto';
import type { Attempt, PaymentState, SplitRecord, SplitStatus, StateStore } from './state.ts';

export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;

export class BudgetError extends Error {}

/**
 * A split that may have gone, for the owner to settle. `id` is "<attempt id>/<split index>";
 * `ref` is its payment hash, to find it in the wallet's history; `minutesAgo` when the boost began.
 */
export interface UnresolvedSplit { id: string; name: string; address: string; account: string | null; sats: number; title: string; ref: string; minutesAgo: number }

/** A boost of one episode, still under way or in the last 24 hours. */
export interface RecentAttempt { active: boolean; minutesAgo: number; totalSats: number; paidSats: number; unknownSats: number; unpaidSats: number }

export interface PlannedSplit { name: string; address: string; account: string | null; sats: number; ref: string }

const counts = (x: SplitRecord, now: number): boolean => {
  if (x.status === 'unpaid') return false;
  if (x.status === 'paid') return x.at === null || x.at > now - BUDGET_WINDOW_MS;
  return true; // planned, sending, unknown
};
const total = (s: PaymentState, now: number) => s.attempts.reduce((a, t) => a + t.splits.reduce((b, x) => b + (counts(x, now) ? x.sats : 0), 0), 0);

/** Still needed: counting, unresolved, under way, or in the last 24 hours (shown before a new boost of the same episode). */
const keep = (t: Attempt, now: number) => t.doneAt === null || t.doneAt > now - BUDGET_WINDOW_MS || t.splits.some((x) => counts(x, now));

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

  /**
   * Splits that may have gone: unknown ones, and `sending` ones of attempts not being paid right
   * now (`active`): a save that failed, or a server that stopped, left them so.
   */
  unresolved(active: ReadonlySet<string>): UnresolvedSplit[] {
    const now = this.#now();
    return this.#state.get().attempts.flatMap((t) => t.splits.flatMap((x, i) => (
      x.status === 'unknown' || (x.status === 'sending' && !active.has(t.id))
        ? [{ id: `${t.id}/${i}`, name: x.name, address: x.address, account: x.account, sats: x.sats, title: t.title, ref: x.ref, minutesAgo: Math.max(0, Math.floor((now - t.startedAt) / 60_000)) }] : []
    )));
  }

  /** The newest boost of this episode (its id), or null: a review is for the episode as it was then. */
  latest(episodeKey: string): string | null {
    const mine = this.#state.get().attempts.filter((t) => t.episodeKey === episodeKey);
    return mine.length ? mine[mine.length - 1]!.id : null;
  }

  /**
   * Boosts the server is done with but couldn't write down as finished (a save failed): finish
   * them now if the disk takes it. Never-sent splits go back; ones being sent stay for the owner.
   */
  finishLeftOver(active: ReadonlySet<string>): void {
    for (const t of this.#state.get().attempts) {
      if (t.doneAt !== null || active.has(t.id)) continue;
      try { this.end(t.id); } catch { return; /* still can't save: try again later */ }
    }
  }

  /** Boosts of this episode under way or in the last 24 hours. */
  recent(episodeKey: string, active: ReadonlySet<string>): RecentAttempt[] {
    const now = this.#now();
    const sum = (t: Attempt, ...st: SplitStatus[]) => t.splits.filter((x) => st.includes(x.status)).reduce((a, x) => a + x.sats, 0);
    return this.#state.get().attempts
      .filter((t) => t.episodeKey === episodeKey && (active.has(t.id) || t.doneAt === null || t.doneAt > now - BUDGET_WINDOW_MS))
      .map((t) => ({
        active: active.has(t.id),
        minutesAgo: Math.max(0, Math.floor((now - t.startedAt) / 60_000)),
        totalSats: sum(t, 'planned', 'sending', 'paid', 'unpaid', 'unknown'),
        paidSats: sum(t, 'paid'),
        unknownSats: sum(t, 'unknown', 'sending'),
        unpaidSats: sum(t, 'unpaid'),
      }));
  }

  /**
   * Write the whole boost down before paying, every split `planned`, saved before this returns;
   * or throw if it is over the largest payment or what the budget has left. Returns its id.
   */
  begin(episodeKey: string, title: string, splits: PlannedSplit[]): string {
    const sats = splits.reduce((a, x) => a + x.sats, 0);
    if (!splits.length || splits.some((x) => !Number.isInteger(x.sats) || x.sats <= 0)) throw new BudgetError('Nothing to pay');
    const id = randomUUID(), now = this.#now();
    this.#state.update((s) => {
      if (sats > s.maxPaymentSats) throw new BudgetError(`That is more than the largest payment allowed (${s.maxPaymentSats} sats, in Settings)`);
      s.attempts = s.attempts.filter((t) => keep(t, now));
      const spent = total(s, now), cap = s.dailyBudgetSats ?? this.#defaultCap;
      if (spent + sats > cap) throw new BudgetError(`That would go over the daily budget (${Math.max(0, cap - spent)} sats left)`);
      s.attempts.push({ id, episodeKey, title, startedAt: now, doneAt: null, splits: splits.map((x) => ({ ...x, status: 'planned', at: null })) });
    });
    return id;
  }

  /** Where split `index` is now: saved before this returns (throws if it could not be). */
  mark(attemptId: string, index: number, status: Exclude<SplitStatus, 'planned'>): void {
    const now = this.#now();
    this.#state.update((s) => {
      const split = s.attempts.find((t) => t.id === attemptId)?.splits[index];
      if (!split) throw new BudgetError('No such payment');
      split.status = status;
      split.at = status === 'sending' ? null : now;
    });
  }

  /** The server is done with it: anything still `planned` was never sent and goes back. */
  end(attemptId: string): void {
    const now = this.#now();
    this.#state.update((s) => {
      const t = s.attempts.find((x) => x.id === attemptId);
      if (!t) return;
      t.doneAt = now;
      for (const x of t.splits) if (x.status === 'planned') { x.status = 'unpaid'; x.at = now; }
    });
  }

  /**
   * The owner checked their wallet about one split ("<attempt id>/<index>"): it went through (it
   * counts for 24 hours from now) or it didn't (given back). Throws if it isn't unresolved.
   */
  resolve(id: string, wentThrough: boolean, active: ReadonlySet<string>): void {
    const [attemptId, i] = id.split('/');
    const now = this.#now();
    this.#state.update((s) => {
      const t = s.attempts.find((x) => x.id === attemptId);
      const split = t && /^\d+$/.test(i ?? '') ? t.splits[Number(i)] : undefined;
      if (!t || !split || !(split.status === 'unknown' || (split.status === 'sending' && !active.has(t.id)))) throw new BudgetError('That was already settled');
      split.status = wentThrough ? 'paid' : 'unpaid';
      split.at = now;
    });
  }
}

/**
 * After a restart: boosts that were being paid. A split never sent (`planned`) goes back; one
 * that may have been sent (`sending`) is unknown, for the owner to settle; paid ones stay paid.
 */
export function recoverAttempts(s: PaymentState, now: number): boolean {
  let changed = false;
  for (const t of s.attempts) {
    if (t.doneAt !== null) continue;
    changed = true;
    t.doneAt = now;
    for (const x of t.splits) {
      if (x.status === 'planned') { x.status = 'unpaid'; x.at = now; }
      else if (x.status === 'sending') { x.status = 'unknown'; x.at = now; }
    }
  }
  return changed;
}
