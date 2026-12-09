/** Types for value-for-value payments (all made in payments/service.ts). */
import type { ValueBlock } from '../value.ts';

export interface WalletStatus {
  /** A wallet connection is set (from .env or Settings). The connection itself never leaves the service. */
  configured: boolean;
  source: 'env' | 'settings' | 'mock' | null;
  /** The wallet's public key, shortened, so the user can tell which wallet it is. */
  walletLabel: string | null;
  /** Payments are switched on (only ever from the Settings screen). */
  enabled: boolean;
  mock: boolean;
  dailyBudgetSats: number;
  spentTodaySats: number;
  satsPerMinute: number;
  /** Shows (by key) whose listener opted in to streaming sats. */
  streamingShows: string[];
}

export interface WalletSettingsUpdate {
  enabled?: boolean;
  dailyBudgetSats?: number;
  satsPerMinute?: number;
}

/** What a payment is for: written into the boostagram so the podcaster sees it. */
export interface PaymentMeta {
  podcast: string;
  episode: string;
  feedUrl: string;
  podcastGuid?: string;
  episodeGuid?: string;
  /** Where in the episode the listener is, in seconds. */
  timestampSeconds?: number;
  speed?: number;
}

export interface BoostRequest {
  sats: number;
  message?: string;
  senderName?: string;
  value: ValueBlock;
  meta: PaymentMeta;
}

export interface PreparedPayment {
  /** Single-use, short-lived: the only thing that can make the prepared payment happen. */
  confirmId: string;
  totalSats: number;
  splits: { name: string; sats: number; type: 'node' | 'lnaddress' }[];
  budgetLeftSats: number;
  expiresAt: number;
}

export interface StreamRequest {
  showKey: string;
  minutes: number;
  value: ValueBlock;
  meta: PaymentMeta;
}

export interface PaymentOutcome {
  name: string;
  sats: number;
  ok: boolean;
  error?: string;
}

export interface PaymentResult {
  paidSats: number;
  outcomes: PaymentOutcome[];
  budgetLeftSats: number;
}

export interface StreamResult extends Partial<PaymentResult> {
  skipped?: string;
}
