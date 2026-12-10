/**
 * The only code that makes a payment. Nothing is paid while payments are locked off in the build
 * (shared/features.ts), whatever is saved in the browser. Otherwise every path checks, in order:
 *   1. payments are switched on (only ever from the Settings screen; off by default);
 *   2. a wallet is configured;
 *   3. the request is well formed (amount, value block, recipients);
 *   4. today's budget has room (reserved before paying, refunded only when certainly unpaid);
 * and then:
 *   - a boost needs a confirmation id that `prepareBoost` handed to the on-screen confirm
 *     dialog: single use, short-lived, and only the server knows what it pays;
 *   - streaming needs the listener's opt-in for that show, and is capped by the real time
 *     since the last stream payment for it.
 */
import { PAYMENTS } from '../../../shared/features.ts';
import type { BoostRequest, PaymentOutcome, PaymentResult, PreparedPayment, StreamRequest, StreamResult, WalletStatus, WalletSettingsUpdate, PaymentMeta } from './types.ts';
import { cleanValueBlock, computeSplits, type SplitPayment, type ValueBlock } from '../value.ts';
import type { StateStore } from './state.ts';
import { Budget, BudgetError } from './budget.ts';
import { tlvRecords } from './boostagram.ts';
import { invoiceForAddress, type JsonFetch } from './lnurl.ts';
import { PaymentError, type Wallet } from './wallet.ts';

export const CONFIRM_TTL_MS = 2 * 60_000;
export const MAX_BOOST_SATS = 1_000_000;
/** One stream payment covers at most this many minutes. */
export const MAX_STREAM_MINUTES = 10;
const MAX_MESSAGE = 500;

export class PaymentRefused extends Error {}

export interface WalletInfo {
  wallet: Wallet | null;
  source: WalletStatus['source'];
  label: string | null;
}

export interface PaymentServiceDeps {
  state: StateStore;
  /** The wallet as configured right now (it can change in Settings). */
  wallet: () => WalletInfo;
  defaultDailyBudget: number;
  getJson: JsonFetch;
  appVersion: string;
  now?: () => number;
  newId?: () => string;
  /** Tests only: shared/features.ts decides. */
  unlocked?: boolean;
}

interface Pending {
  kind: 'boost';
  splits: SplitPayment[];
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
  #newId: () => string;
  #pending = new Map<string, Pending>();
  #lastStreamAt = new Map<string, number>();

  constructor(deps: PaymentServiceDeps) {
    this.#deps = deps;
    this.#unlocked = deps.unlocked ?? PAYMENTS;
    this.#now = deps.now ?? Date.now;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    this.#budget = new Budget(deps.state, deps.defaultDailyBudget, this.#now);
  }

  status(): WalletStatus {
    const s = this.#deps.state.get();
    const w = this.#deps.wallet();
    return {
      configured: w.wallet !== null,
      source: w.source,
      walletLabel: w.label,
      enabled: this.#unlocked && s.paymentsEnabled,
      mock: w.wallet?.kind === 'mock',
      dailyBudgetSats: this.#budget.cap(),
      spentTodaySats: this.#budget.spentToday(),
      satsPerMinute: s.satsPerMinute,
      streamingShows: this.#unlocked ? s.streamingShows : [],
    };
  }

  updateSettings(update: WalletSettingsUpdate): WalletStatus {
    this.#checkLock();
    this.#deps.state.update((s) => {
      if (typeof update.enabled === 'boolean') s.paymentsEnabled = update.enabled;
      if (typeof update.dailyBudgetSats === 'number' && Number.isInteger(update.dailyBudgetSats) && update.dailyBudgetSats >= 0 && update.dailyBudgetSats <= MAX_BOOST_SATS) s.dailyBudgetSats = update.dailyBudgetSats;
      if (typeof update.satsPerMinute === 'number' && Number.isInteger(update.satsPerMinute) && update.satsPerMinute >= 1 && update.satsPerMinute <= 1000) s.satsPerMinute = update.satsPerMinute;
    });
    // Switching off also forgets anything waiting for confirmation.
    if (update.enabled === false) this.#pending.clear();
    return this.status();
  }

  setStreaming(showKey: string, on: boolean): WalletStatus {
    this.#checkLock();
    if (typeof showKey !== 'string' || !showKey || showKey.length > 2048) throw new PaymentRefused('Unknown show');
    this.#deps.state.update((s) => {
      const set = new Set(s.streamingShows);
      if (on) set.add(showKey); else set.delete(showKey);
      s.streamingShows = [...set];
    });
    if (!on) this.#lastStreamAt.delete(showKey);
    return this.status();
  }

  #ready(): Wallet {
    this.#checkLock();
    if (!this.#deps.state.get().paymentsEnabled) throw new PaymentRefused('Payments are switched off (Settings → Value for value)');
    const { wallet } = this.#deps.wallet();
    if (!wallet) throw new PaymentRefused('No wallet is connected');
    return wallet;
  }

  #checkLock(): void {
    if (!this.#unlocked) throw new PaymentRefused('This version of Sofa Podcasts cannot make payments');
  }

  #splits(totalSats: number, valueInput: unknown): SplitPayment[] {
    const value: ValueBlock | null = cleanValueBlock(valueInput);
    if (!value) throw new PaymentRefused('This show has no usable value block');
    const splits = computeSplits(totalSats, value.recipients);
    if (!splits.length) throw new PaymentRefused('That amount is too small to split between the recipients');
    return splits;
  }

  /** Step 1 of a boost: work out who gets what. Pays nothing. */
  prepareBoost(req: BoostRequest): PreparedPayment {
    this.#ready();
    const sats = req?.sats;
    if (typeof sats !== 'number' || !Number.isInteger(sats) || sats < 1 || sats > MAX_BOOST_SATS) throw new PaymentRefused('Choose a whole number of sats');
    const splits = this.#splits(sats, req.value);
    const totalSats = splits.reduce((a, p) => a + p.sats, 0);
    const left = this.#budget.left();
    if (totalSats > left) throw new PaymentRefused(`That is more than today's budget has left (${left} sats)`);
    this.#sweep();
    const confirmId = this.#newId();
    const expiresAt = this.#now() + CONFIRM_TTL_MS;
    this.#pending.set(confirmId, { kind: 'boost', splits, totalSats, message: text(req.message, MAX_MESSAGE), senderName: text(req.senderName, 60), meta: cleanMeta(req.meta), expiresAt });
    return {
      confirmId,
      totalSats,
      splits: splits.map((p) => ({ name: p.recipient.name, sats: p.sats, type: p.recipient.type })),
      budgetLeftSats: left,
      expiresAt,
    };
  }

  /** Step 2 of a boost: the listener pressed Send on the confirm dialog. */
  async confirm(confirmId: unknown): Promise<PaymentResult> {
    const wallet = this.#ready();
    if (typeof confirmId !== 'string') throw new PaymentRefused('Nothing to confirm');
    const pending = this.#pending.get(confirmId);
    // Single use: gone whatever happens next.
    this.#pending.delete(confirmId);
    if (!pending) throw new PaymentRefused('That boost was already sent or cancelled');
    if (pending.expiresAt < this.#now()) throw new PaymentRefused('That boost waited too long: please try again');
    return this.#pay(wallet, 'boost', pending.splits, pending.totalSats, pending.meta, pending.message, pending.senderName);
  }

  cancel(confirmId: unknown): void {
    if (typeof confirmId === 'string') this.#pending.delete(confirmId);
  }

  /** Streaming sats for minutes listened, for a show the listener opted in to. */
  async stream(req: StreamRequest): Promise<StreamResult> {
    const wallet = this.#ready();
    const s = this.#deps.state.get();
    if (!req || typeof req.showKey !== 'string' || !s.streamingShows.includes(req.showKey)) throw new PaymentRefused('Streaming is not switched on for this show');
    const asked = typeof req.minutes === 'number' && Number.isFinite(req.minutes) ? req.minutes : 0;
    const now = this.#now();
    const last = this.#lastStreamAt.get(req.showKey);
    // Never pay for more minutes than have really passed since the last stream payment.
    const elapsed = last === undefined ? MAX_STREAM_MINUTES : (now - last) / 60_000 + 0.25;
    const minutes = Math.max(0, Math.min(asked, MAX_STREAM_MINUTES, elapsed));
    const sats = Math.floor(minutes * s.satsPerMinute);
    if (sats < 1) return { skipped: 'Less than one sat to send' };
    if (sats > this.#budget.left()) return { skipped: "Today's budget is used up" };
    let splits: SplitPayment[];
    try { splits = this.#splits(sats, req.value); } catch (e) { return { skipped: (e as Error).message }; }
    this.#lastStreamAt.set(req.showKey, now);
    const total = splits.reduce((a, p) => a + p.sats, 0);
    return this.#pay(wallet, 'stream', splits, total, cleanMeta(req.meta));
  }

  async #pay(wallet: Wallet, action: 'boost' | 'stream', splits: SplitPayment[], totalSats: number, meta: PaymentMeta, message?: string, senderName?: string): Promise<PaymentResult> {
    this.#checkLock();
    try { this.#budget.reserve(totalSats); } catch (e) {
      throw new PaymentRefused(e instanceof BudgetError ? e.message : 'Budget check failed');
    }
    const boostId = this.#newId();
    const outcomes: PaymentOutcome[] = [];
    let refund = 0;
    for (const split of splits) {
      const { recipient, sats } = split;
      try {
        if (recipient.type === 'node') {
          await wallet.payKeysend({
            amountMsats: sats * 1000,
            pubkey: recipient.address,
            tlvRecords: tlvRecords({ action, meta, recipient, sats, totalSats, message, senderName, boostId, appVersion: this.#deps.appVersion, now: this.#now() }),
          });
        } else {
          const invoice = await invoiceForAddress(recipient.address, sats * 1000, message, this.#deps.getJson);
          await wallet.payInvoice(invoice, sats * 1000);
        }
        outcomes.push({ name: recipient.name, sats, ok: true });
      } catch (e) {
        // Only a payment that certainly did not happen goes back into today's budget.
        const certain = !(e instanceof PaymentError) || e.definite;
        if (certain) refund += sats;
        outcomes.push({ name: recipient.name, sats, ok: false, error: (e as Error).message.slice(0, 200) });
      }
    }
    this.#budget.refund(refund);
    return { paidSats: outcomes.filter((o) => o.ok).reduce((a, o) => a + o.sats, 0), outcomes, budgetLeftSats: this.#budget.left() };
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(id);
  }
}
