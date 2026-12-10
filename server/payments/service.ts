/**
 * The only code that pays from the wallet, on the server: the page can only ask it to. Nothing is
 * paid while the wallet is locked off in the build (WALLET in shared/features.ts). Otherwise a boost from
 * the wallet takes two steps:
 *   1. prepare: payments are switched on (only ever from the Settings screen; off by default), a
 *      wallet was added, the request is well formed, it is no bigger than the largest payment
 *      allowed and the budget has room. The Lightning-address invoices are fetched and checked
 *      now (lnurl.ts), so the review screen shows exactly what Send pays.
 *   2. confirm: a single-use, short-lived id that only the review screen has. Nothing has changed
 *      since the review (the wallet, the switch, an invoice running out): else review again.
 * Paying: the whole boost (every split, with its payment hash or id) is written down against the
 * budget before anything is sent; each split is saved as `sending` before it is published and its
 * outcome saved as it arrives (budget.ts). Before each split the service checks again that
 * payments are still on, the limits weren't lowered and the wallet is the same, so Remove,
 * switching off or a lower limit stops what has not been sent. Each split ends paid, unpaid
 * (certain) or unknown (it may have gone); only unpaid goes back into the budget. Messages are
 * this app's own, never a wallet's.
 */
import { createHash, randomBytes } from 'node:crypto';
import { WALLET } from '../../shared/features.ts';
import type { BoostRequest, OutcomeStatus, PaymentMeta, PaymentOutcome, PaymentResult, PreparedPayment, WalletSettingsUpdate, WalletStatus } from '../../shared/payments.ts';
import { cleanValueBlock, computeSplits, isUnusable, UNUSABLE_MESSAGE, VALUE_FORMAT, type ValueBlock, type ValueRecipient } from '../../src/lib/value.ts';
import type { StateStore } from './state.ts';
import { Budget, BudgetError, type RecentAttempt } from './budget.ts';
import { tlvRecords } from './boostagram.ts';
import { LnurlError, MIN_INVOICE_LIFE_MS, requestInvoice, type JsonFetch } from './lnurl.ts';
import { PaymentError, STOPPED, type Wallet } from './wallet.ts';

export const CONFIRM_TTL_MS = 2 * 60_000;
export const MAX_BOOST_SATS = 1_000_000;
const MAX_MESSAGE = 500;

export class PaymentRefused extends Error {}

/** WalletInfo.open could not give a wallet; its message is this app's own, for the TV. */
export class WalletUnavailable extends Error {}

/** The fixed things the TV says about a split. */
export const NOTES = {
  stopped: 'Not sent: payments were switched off, a limit was lowered or the wallet changed',
  notSaved: 'Not sent: the payment could not be written down first',
  notSent: 'Not sent: the wallet could not be reached',
  ranOut: 'Not sent: the recipient’s invoice ran out',
  unknown: 'Not sure this went through: check your wallet before trying again',
  INSUFFICIENT_BALANCE: 'Not paid: not enough in the wallet',
  QUOTA_EXCEEDED: 'Not paid: over the wallet’s own budget for the TV',
  RATE_LIMITED: 'Not paid: the wallet asked to slow down',
  RESTRICTED: 'Not paid: the wallet did not allow it',
  UNAUTHORIZED: 'Not paid: the wallet did not allow it',
  NOT_IMPLEMENTED: 'Not paid: the wallet can’t make this kind of payment',
  refused: 'Not paid: the wallet said no',
} as const;

export interface WalletInfo {
  /** Opened when a payment needs it (the keyring is asked then, not before). */
  open: () => Promise<Wallet>;
  label: string | null;
  keptIn: WalletStatus['keptIn'];
  /** Changes whenever a wallet is added or removed. */
  generation: number;
}

export interface PaymentServiceDeps {
  state: StateStore;
  /** The wallet as it is right now (it can change in Settings). */
  wallet: () => WalletInfo;
  defaultDailyBudget: number;
  getJson: JsonFetch;
  appVersion: string;
  /** The payment clock (budget, confirmations). */
  now?: () => number;
  /** The wall clock: invoices' expiry is written in it. */
  wallNow?: () => number;
  newId?: () => string;
  /** Why nothing may be paid right now (another server owns the payment folder, say); null when fine. */
  blocked?: () => string | null;
  /** Tests only: shared/features.ts decides. */
  unlocked?: boolean;
}

interface Planned {
  recipient: ValueRecipient;
  sats: number;
  /** Written down before it is sent: the payment hash (an invoice's, or sha256 of a keysend's preimage). */
  ref: string;
  /** Keysend: the preimage chosen here (the wallet sends it with the payment). */
  preimage?: string;
  /** Lightning addresses: the checked invoice that Send pays. */
  invoice?: { bolt11: string; paymentHash: string; expiresAt: number };
}

/** What a payment was authorised under: if either changes, nothing more is sent. */
interface Grant { walletGen: number; authGen: number }

interface Pending extends Grant {
  splits: Planned[];
  totalSats: number;
  message?: string;
  meta: PaymentMeta;
  episodeKey: string;
  /** The episode's boosts on record when this was reviewed: one started since means review again. */
  knownAttempts: Set<string>;
  expiresAt: number;
}

/**
 * Which episode, as a hash: boosts of the same one are shown before another is sent. The feed's
 * address (which can hold a private token) is hashed, never kept.
 */
export function episodeKey(meta: PaymentMeta): string {
  return createHash('sha256').update(JSON.stringify([meta.feedUrl, meta.episodeGuid ?? meta.episode])).digest('hex').slice(0, 32);
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max);
  return clean || undefined;
}

function cleanMeta(input: unknown): PaymentMeta {
  const m = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const meta: PaymentMeta = {
    podcast: text(m.podcast, 200) ?? 'Unknown podcast',
    episode: text(m.episode, 300) ?? 'Unknown episode',
    feedUrl: text(m.feedUrl, 2048) ?? '',
  };
  const podcastGuid = text(m.podcastGuid, 200);
  const episodeGuid = text(m.episodeGuid, 500);
  if (podcastGuid) meta.podcastGuid = podcastGuid;
  if (episodeGuid) meta.episodeGuid = episodeGuid;
  if (typeof m.timestampSeconds === 'number' && Number.isFinite(m.timestampSeconds) && m.timestampSeconds >= 0) meta.timestampSeconds = Math.floor(m.timestampSeconds);
  if (typeof m.speed === 'number' && m.speed > 0 && m.speed <= 4) meta.speed = m.speed;
  return meta;
}

export class PaymentService {
  #deps: PaymentServiceDeps;
  #budget: Budget;
  #unlocked: boolean;
  #now: () => number;
  #wallNow: () => number;
  #newId: () => string;
  #pending = new Map<string, Pending>();
  #authGen = 0;
  /** Attempts being paid by this server right now. */
  #active = new Set<string>();

  constructor(deps: PaymentServiceDeps) {
    this.#deps = deps;
    this.#unlocked = deps.unlocked ?? WALLET;
    this.#now = deps.now ?? Date.now;
    this.#wallNow = deps.wallNow ?? Date.now;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#budget = new Budget(deps.state, deps.defaultDailyBudget, this.#now);
  }

  status(): WalletStatus {
    this.#tidy();
    const s = this.#deps.state.get();
    const w = this.#deps.wallet();
    return {
      configured: w.label !== null,
      walletLabel: w.label,
      keptIn: w.keptIn,
      enabled: this.#unlocked && s.paymentsEnabled,
      dailyBudgetSats: this.#budget.cap(),
      spentSats: this.#budget.spent(),
      maxPaymentSats: s.maxPaymentSats,
      // Shown even with payments locked off, so a payment that may have gone is never forgotten.
      unresolved: this.#budget.unresolved(this.#active),
    };
  }

  /**
   * The owner checked their wallet about an unresolved split: it went through (it counts for 24
   * hours more), or it didn't (its sats go back into the budget). Only ever by an explicit choice.
   */
  resolve(id: unknown, wentThrough: unknown): WalletStatus {
    this.#checkLock();
    if (typeof id !== 'string' || typeof wentThrough !== 'boolean') throw new PaymentRefused('Say whether it went through');
    try { this.#budget.resolve(id, wentThrough, this.#active); } catch (e) { throw new PaymentRefused(e instanceof BudgetError ? e.message : 'That could not be saved'); }
    return this.status();
  }

  updateSettings(update: WalletSettingsUpdate): WalletStatus {
    this.#checkLock();
    const u = update && typeof update === 'object' ? update : {};
    const before = this.#deps.state.get();
    const capBefore = this.#budget.cap();
    this.#deps.state.update((s) => {
      if (typeof u.enabled === 'boolean') s.paymentsEnabled = u.enabled;
      if (typeof u.dailyBudgetSats === 'number' && Number.isInteger(u.dailyBudgetSats) && u.dailyBudgetSats >= 0 && u.dailyBudgetSats <= MAX_BOOST_SATS) s.dailyBudgetSats = u.dailyBudgetSats;
      if (typeof u.maxPaymentSats === 'number' && Number.isInteger(u.maxPaymentSats) && u.maxPaymentSats >= 1 && u.maxPaymentSats <= MAX_BOOST_SATS) s.maxPaymentSats = u.maxPaymentSats;
    });
    // Switching off, or lowering either limit, stops what is being paid (only what was not sent
    // yet is given back) and forgets anything waiting for confirmation.
    const after = this.#deps.state.get();
    if (u.enabled === false || after.maxPaymentSats < before.maxPaymentSats || this.#budget.cap() < capBefore) this.invalidate();
    return this.status();
  }

  /** Payments switched off, or the wallet added or removed: nothing prepared or under way goes on. */
  invalidate(): void {
    this.#authGen++;
    this.#pending.clear();
  }

  #ready(): WalletInfo {
    this.#checkLock();
    if (!this.#deps.state.get().paymentsEnabled) throw new PaymentRefused('Payments are switched off (Settings → Value for value)');
    const info = this.#deps.wallet();
    if (!info.label) throw new PaymentRefused('No wallet is connected');
    return info;
  }

  #checkLock(): void {
    if (!this.#unlocked) throw new PaymentRefused('This version of Sofa Podcasts cannot make payments');
    const blocked = this.#deps.blocked?.();
    if (blocked) throw new PaymentRefused(blocked);
  }

  /** Boosts left unfinished by a failed save: finished now, if saving works again. */
  #tidy(): void {
    if (this.#unlocked && !this.#deps.blocked?.()) this.#budget.finishLeftOver(this.#active);
  }

  /** Still allowed to send, under the grant it started with? */
  #authorised(grant: Grant): boolean {
    if (!this.#unlocked || this.#deps.blocked?.() || !this.#deps.state.get().paymentsEnabled || grant.authGen !== this.#authGen) return false;
    const w = this.#deps.wallet();
    return w.label !== null && w.generation === grant.walletGen;
  }

  #splits(totalSats: number, valueInput: unknown): Planned[] {
    // An episode's own block that can't be used: nothing is paid (never the show's recipients instead).
    if (isUnusable(valueInput)) throw new PaymentRefused(UNUSABLE_MESSAGE);
    const value: ValueBlock | null = cleanValueBlock(valueInput);
    if (!value) throw new PaymentRefused('This show has no usable value block');
    // A keysend recipient from before routing records were kept exactly may have lost its account:
    // it needs the feed read again.
    if (value.format !== VALUE_FORMAT && value.recipients.some((r) => r.type === 'node')) throw new PaymentRefused('This show’s payment details need refreshing: open the show again and retry');
    const splits = computeSplits(totalSats, value.recipients);
    if (!splits.length) throw new PaymentRefused('That amount is too small to split between the recipients');
    return splits.map(({ recipient, sats }) => {
      const preimage = randomBytes(32).toString('hex');
      return { recipient, sats, preimage, ref: createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') };
    });
  }

  /** Step 1 of a boost: work out who gets what, and fetch the invoices. Pays nothing. */
  async prepareBoost(req: BoostRequest): Promise<PreparedPayment> {
    const info = this.#ready();
    const grant: Grant = { walletGen: info.generation, authGen: this.#authGen };
    const sats = req?.sats;
    if (typeof sats !== 'number' || !Number.isInteger(sats) || sats < 1 || sats > MAX_BOOST_SATS) throw new PaymentRefused('Choose a whole number of sats');
    const splits = this.#splits(sats, req.value);
    const totalSats = splits.reduce((a, p) => a + p.sats, 0);
    const left = this.#budget.left(), max = this.#deps.state.get().maxPaymentSats;
    if (totalSats > max) throw new PaymentRefused(`That is more than the largest payment allowed (${max} sats, in Settings)`);
    if (totalSats > left) throw new PaymentRefused(`That is more than the daily budget has left (${left} sats)`);
    const message = text(req.message, MAX_MESSAGE);
    for (const split of splits) {
      if (split.recipient.type !== 'lnaddress') continue;
      try {
        const got = await requestInvoice(split.recipient.address, split.sats * 1000, message, this.#deps.getJson, this.#wallNow);
        split.invoice = { bolt11: got.invoice, paymentHash: got.decoded.paymentHash, expiresAt: got.expiresAt };
        split.ref = got.decoded.paymentHash;
        delete split.preimage;
      } catch (e) {
        throw new PaymentRefused(`${split.recipient.name || split.recipient.address}: ${e instanceof LnurlError ? e.message : 'the Lightning address did not answer'}`);
      }
    }
    if (!this.#authorised(grant)) throw new PaymentRefused('Payments were switched off or the wallet changed');
    this.#sweep();
    const meta = cleanMeta(req.meta);
    const key = episodeKey(meta);
    const recent = this.#budget.recent(key, this.#active);
    // One boost of an episode at a time: never a second while the first is still being sent.
    if (recent.some((r) => r.active)) throw new PaymentRefused('A boost of this episode is still being sent. Wait for it to finish.');
    const confirmId = this.#newId();
    this.#pending.set(confirmId, { ...grant, splits, totalSats, message, meta, episodeKey: key, knownAttempts: new Set(this.#budget.attemptIds(key)), expiresAt: this.#now() + CONFIRM_TTL_MS });
    return {
      // Shown on the review, before Send: boosts of this episode in the last 24 hours.
      ...(recent.length ? { recent } : {}),
      confirmId,
      totalSats,
      splits: splits.map((p) => ({ name: p.recipient.name, address: p.recipient.address, sats: p.sats, type: p.recipient.type, ...(p.recipient.customValue ? { account: p.recipient.customValue } : {}) })),
      budgetLeftSats: left,
    };
  }

  /** Step 2 of a boost: the listener pressed Send on the review screen. */
  async confirm(confirmId: unknown): Promise<PaymentResult> {
    const result = await this.#confirm(confirmId);
    return { ...result, budgetLeftSats: this.#budget.left() };
  }

  async #confirm(confirmId: unknown): Promise<PaymentResult> {
    const info = this.#ready();
    if (typeof confirmId !== 'string') throw new PaymentRefused('Nothing to confirm');
    const pending = this.#pending.get(confirmId);
    // Single use: gone whatever happens next.
    this.#pending.delete(confirmId);
    if (!pending) throw new PaymentRefused('That boost was already sent or cancelled');
    if (pending.expiresAt < this.#now()) throw new PaymentRefused('That boost waited too long: please try again');
    if (!this.#authorised(pending)) throw new PaymentRefused('Payments were switched off or the wallet changed: please review the boost again');
    const wall = this.#wallNow();
    if (pending.splits.some((p) => p.invoice && p.invoice.expiresAt - wall < MIN_INVOICE_LIFE_MS)) throw new PaymentRefused('An invoice ran out: please review the boost again');
    return this.#pay(info, pending);
  }

  cancel(confirmId: unknown): void {
    if (typeof confirmId === 'string') this.#pending.delete(confirmId);
  }

  async #pay(info: WalletInfo, p: Pending): Promise<PaymentResult> {
    this.#checkLock();
    this.#tidy();
    if (this.#budget.recent(p.episodeKey, this.#active).some((r) => r.active)) throw new PaymentRefused('A boost of this episode is still being sent. Wait for it to finish.');
    // Reviewed before another boost of this episode began (another screen, a lost reply): the
    // review didn't show it, so review again.
    // (Only a boost started since counts: an old one dropped from the record changes nothing.)
    if (this.#budget.attemptIds(p.episodeKey).some((id) => !p.knownAttempts.has(id))) throw new PaymentRefused('This episode was boosted since that review: please review the boost again');
    let attemptId: string;
    try {
      attemptId = this.#budget.begin(p.episodeKey, `${p.meta.podcast}: ${p.meta.episode}`.slice(0, 300), p.splits.map((x) => ({
        name: x.recipient.name, address: x.recipient.address, account: x.recipient.customValue ?? null, sats: x.sats, ref: x.ref,
      })));
    } catch (e) {
      throw new PaymentRefused(e instanceof BudgetError ? e.message : 'Budget check failed');
    }
    this.#active.add(attemptId);
    try {
      let wallet: Wallet;
      try { wallet = await info.open(); } catch (e) {
        throw new PaymentRefused(e instanceof WalletUnavailable ? e.message : 'The wallet could not be opened');
      }
      const outcomes: PaymentOutcome[] = [];
      // A save that fails leaves the split as it was written down (planned or sending): counted,
      // and shown as unresolved once this attempt is over, never forgotten.
      const record = (i: number, status: 'paid' | 'unpaid' | 'unknown') => { try { this.#budget.mark(attemptId, i, status); } catch { /* stays counted */ } };
      const end = (i: number, status: OutcomeStatus, note?: string) => {
        const split = p.splits[i]!;
        outcomes.push({ name: split.recipient.name, address: split.recipient.address, sats: split.sats, status, ...(note ? { note } : {}) });
        record(i, status);
      };
      for (const [i, split] of p.splits.entries()) {
        const { recipient, sats } = split;
        // Checked right before each one: Remove, switching off or a lower limit stops the rest.
        if (!this.#authorised(p)) { end(i, 'unpaid', NOTES.stopped); continue; }
        if (split.invoice && split.invoice.expiresAt <= this.#wallNow()) { end(i, 'unpaid', NOTES.ranOut); continue; }
        // Written down before it goes out; if that can't be saved, it doesn't go.
        try { this.#budget.mark(attemptId, i, 'sending'); } catch { end(i, 'unpaid', NOTES.notSaved); continue; }
        // Asked again inside the wallet, right before the request is published (on every relay).
        const allowed = { stillAllowed: () => this.#authorised(p) };
        try {
          if (split.invoice) await wallet.payInvoice(split.invoice.bolt11, sats * 1000, split.invoice.paymentHash, allowed);
          else {
            await wallet.payKeysend({
              amountMsats: sats * 1000,
              pubkey: recipient.address,
              tlvRecords: tlvRecords({ action: 'boost', recipient, sats, totalSats: p.totalSats, message: p.message }),
              preimage: split.preimage!,
            }, allowed);
          }
          end(i, 'paid');
        } catch (e) {
          // Only a payment that certainly did not happen goes back into the budget.
          if (e instanceof PaymentError && e.definite) end(i, 'unpaid', e.code === STOPPED ? NOTES.stopped : e.stage === 'not-sent' ? NOTES.notSent : NOTES[(e.code ?? 'refused') as keyof typeof NOTES] ?? NOTES.refused);
          else end(i, 'unknown', NOTES.unknown);
        }
      }
      const sum = (status: OutcomeStatus) => outcomes.filter((o) => o.status === status).reduce((a, o) => a + o.sats, 0);
      return { paidSats: sum('paid'), unknownSats: sum('unknown'), outcomes, budgetLeftSats: 0 };
    } finally {
      // Anything never sent goes back. If even this can't be saved, the splits stay as written
      // down: counted, and the ones that may have gone are shown as unresolved.
      try { this.#budget.end(attemptId); } catch { /* see above */ }
      this.#active.delete(attemptId);
    }
  }

  /** Boosts of an episode under way or in the last 24 hours (the Boost screen shows them first). */
  recent(metaInput: unknown): { attempts: RecentAttempt[] } {
    this.#checkLock();
    return { attempts: this.#budget.recent(episodeKey(cleanMeta(metaInput)), this.#active) };
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(id);
  }
}
