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
 * Paying: the amount is reserved against the budget and saved before anything is sent. Before
 * each split the service checks again that payments are still on and the wallet is the same, so
 * Remove or switching off stops what has not been sent. Each split ends paid, unpaid (certain)
 * or unknown (it may have gone); only unpaid goes back into the budget. Messages are this app's
 * own, never a wallet's.
 */
import { WALLET } from '../../shared/features.ts';
import type { BoostRequest, OutcomeStatus, PaymentMeta, PaymentOutcome, PaymentResult, PreparedPayment, WalletSettingsUpdate, WalletStatus } from '../../shared/payments.ts';
import { cleanValueBlock, computeSplits, type ValueBlock, type ValueRecipient } from '../../src/lib/value.ts';
import type { StateStore } from './state.ts';
import { Budget, BudgetError } from './budget.ts';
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
  stopped: 'Not sent: payments were switched off or the wallet changed',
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
  /** Lightning addresses: the checked invoice that Send pays. */
  invoice?: { bolt11: string; paymentHash: string; expiresAt: number };
}

/** What a payment was authorised under: if either changes, nothing more is sent. */
interface Grant { walletGen: number; authGen: number }

interface Pending extends Grant {
  splits: Planned[];
  totalSats: number;
  message?: string;
  senderName?: string;
  meta: PaymentMeta;
  expiresAt: number;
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

  constructor(deps: PaymentServiceDeps) {
    this.#deps = deps;
    this.#unlocked = deps.unlocked ?? WALLET;
    this.#now = deps.now ?? Date.now;
    this.#wallNow = deps.wallNow ?? Date.now;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#budget = new Budget(deps.state, deps.defaultDailyBudget, this.#now);
  }

  status(): WalletStatus {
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
      unresolved: this.#budget.unresolved().map(({ id, name, address, sats }) => ({ id, name, address, sats })),
    };
  }

  /**
   * The owner checked their wallet about an unresolved split: it went through (it counts for 24
   * hours more), or it didn't (its sats go back into the budget). Only ever by an explicit choice.
   */
  resolve(id: unknown, wentThrough: unknown): WalletStatus {
    this.#checkLock();
    if (typeof id !== 'string' || typeof wentThrough !== 'boolean') throw new PaymentRefused('Say whether it went through');
    try { this.#budget.resolve(id, wentThrough); } catch (e) { throw new PaymentRefused(e instanceof BudgetError ? e.message : 'That could not be saved'); }
    return this.status();
  }

  updateSettings(update: WalletSettingsUpdate): WalletStatus {
    this.#checkLock();
    const u = update && typeof update === 'object' ? update : {};
    this.#deps.state.update((s) => {
      if (typeof u.enabled === 'boolean') s.paymentsEnabled = u.enabled;
      if (typeof u.dailyBudgetSats === 'number' && Number.isInteger(u.dailyBudgetSats) && u.dailyBudgetSats >= 0 && u.dailyBudgetSats <= MAX_BOOST_SATS) s.dailyBudgetSats = u.dailyBudgetSats;
      if (typeof u.maxPaymentSats === 'number' && Number.isInteger(u.maxPaymentSats) && u.maxPaymentSats >= 1 && u.maxPaymentSats <= MAX_BOOST_SATS) s.maxPaymentSats = u.maxPaymentSats;
    });
    // Switching off stops what is being paid and forgets anything waiting for confirmation.
    if (u.enabled === false) this.invalidate();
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

  /** Still allowed to send, under the grant it started with? */
  #authorised(grant: Grant): boolean {
    if (!this.#unlocked || this.#deps.blocked?.() || !this.#deps.state.get().paymentsEnabled || grant.authGen !== this.#authGen) return false;
    const w = this.#deps.wallet();
    return w.label !== null && w.generation === grant.walletGen;
  }

  #splits(totalSats: number, valueInput: unknown): Planned[] {
    const value: ValueBlock | null = cleanValueBlock(valueInput);
    if (!value) throw new PaymentRefused('This show has no usable value block');
    const splits = computeSplits(totalSats, value.recipients);
    if (!splits.length) throw new PaymentRefused('That amount is too small to split between the recipients');
    return splits.map(({ recipient, sats }) => ({ recipient, sats }));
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
      } catch (e) {
        throw new PaymentRefused(`${split.recipient.name || split.recipient.address}: ${e instanceof LnurlError ? e.message : 'the Lightning address did not answer'}`);
      }
    }
    if (!this.#authorised(grant)) throw new PaymentRefused('Payments were switched off or the wallet changed');
    this.#sweep();
    const confirmId = this.#newId();
    this.#pending.set(confirmId, { ...grant, splits, totalSats, message, senderName: text(req.senderName, 60), meta: cleanMeta(req.meta), expiresAt: this.#now() + CONFIRM_TTL_MS });
    return {
      confirmId,
      totalSats,
      splits: splits.map((p) => ({ name: p.recipient.name, address: p.recipient.address, sats: p.sats, type: p.recipient.type, ...(p.recipient.customValue ? { account: p.recipient.customValue } : {}) })),
      budgetLeftSats: left,
    };
  }

  /** Step 2 of a boost: the listener pressed Send on the review screen. */
  async confirm(confirmId: unknown): Promise<PaymentResult> {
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
    let spendId: string;
    try { spendId = this.#budget.reserve(p.totalSats); } catch (e) {
      throw new PaymentRefused(e instanceof BudgetError ? e.message : 'Budget check failed');
    }
    let wallet: Wallet;
    try { wallet = await info.open(); } catch (e) {
      this.#budget.finish(spendId, p.totalSats);
      throw new PaymentRefused(e instanceof WalletUnavailable ? e.message : 'The wallet could not be opened');
    }
    const boostId = this.#newId();
    const outcomes: PaymentOutcome[] = [];
    const unknown: { name: string; address: string; sats: number }[] = [];
    let unpaid = 0;
    const end = (split: Planned, status: OutcomeStatus, note?: string) => {
      if (status === 'unpaid') unpaid += split.sats;
      if (status === 'unknown') unknown.push({ name: split.recipient.name, address: split.recipient.address, sats: split.sats });
      outcomes.push({ name: split.recipient.name, address: split.recipient.address, sats: split.sats, status, ...(note ? { note } : {}) });
    };
    for (const split of p.splits) {
      const { recipient, sats } = split;
      // Checked right before each one: Remove or switching off stops the rest.
      if (!this.#authorised(p)) { end(split, 'unpaid', NOTES.stopped); continue; }
      if (split.invoice && split.invoice.expiresAt <= this.#wallNow()) { end(split, 'unpaid', NOTES.ranOut); continue; }
      // Asked again inside the wallet, right before the request is published (on every relay).
      const allowed = { stillAllowed: () => this.#authorised(p) };
      try {
        if (split.invoice) await wallet.payInvoice(split.invoice.bolt11, sats * 1000, split.invoice.paymentHash, allowed);
        else {
          await wallet.payKeysend({
            amountMsats: sats * 1000,
            pubkey: recipient.address,
            tlvRecords: tlvRecords({ action: 'boost', meta: p.meta, recipient, sats, totalSats: p.totalSats, message: p.message, senderName: p.senderName, boostId, appVersion: this.#deps.appVersion, now: this.#wallNow() }),
          }, allowed);
        }
        end(split, 'paid');
      } catch (e) {
        // Only a payment that certainly did not happen goes back into the budget.
        if (e instanceof PaymentError && e.definite) end(split, 'unpaid', e.code === STOPPED ? NOTES.stopped : e.stage === 'not-sent' ? NOTES.notSent : NOTES[(e.code ?? 'refused') as keyof typeof NOTES] ?? NOTES.refused);
        else end(split, 'unknown', NOTES.unknown);
      }
    }
    // Unknown splits stay counted, unresolved, until the owner says what happened.
    this.#budget.finish(spendId, unpaid, unknown);
    const sum = (status: OutcomeStatus) => outcomes.filter((o) => o.status === status).reduce((a, o) => a + o.sats, 0);
    return { paidSats: sum('paid'), unknownSats: sum('unknown'), outcomes, budgetLeftSats: this.#budget.left() };
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(id);
  }
}
