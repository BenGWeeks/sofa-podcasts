/** Types for value-for-value payments, shared by the page and the server (server/payments/service.ts makes every payment). */
import type { ValueBlock } from '../src/lib/value.ts';

export interface WalletStatus {
  /** A wallet was added from a phone. Its connection string never leaves the server. */
  configured: boolean;
  /** The wallet's public key, shortened, so the person can tell which wallet it is. */
  walletLabel: string | null;
  /** Where the key that unlocks it is kept: the desktop keyring, or a file only this account can read. */
  keptIn: 'keyring' | 'file' | null;
  /** Payments from the wallet are switched on (only ever from the Settings screen). */
  enabled: boolean;
  /** At most this much in any 24 hours. */
  dailyBudgetSats: number;
  /** Paid in the last 24 hours. */
  spentSats: number;
  /** No single payment is bigger than this. */
  maxPaymentSats: number;
  satsPerMinute: number;
  /** Shows (by key) whose listener opted in to streaming sats. */
  streamingShows: string[];
  /** The phone's add-wallet page is open. */
  pairing?: boolean;
  /** The saved settings could not be read: nothing is paid until that is fixed. */
  problem?: string | null;
}

export interface WalletSettingsUpdate {
  enabled?: boolean;
  dailyBudgetSats?: number;
  maxPaymentSats?: number;
  satsPerMinute?: number;
}

/** POST /api/wallet/pairing: the address of the one-time page the phone opens. */
export type PairingReply = { ok: true; url: string; expiresAt: number } | { ok: false; message: string };

/** POST /api/qr/invoice: a boost paid by scanning a code with the phone's own wallet. */
export interface QrBoostRequest {
  sats: number;
  message?: string;
  value: unknown;
}

export interface QrInvoice {
  /** To ask whether it has been paid (GET /api/qr/paid?id=). */
  id: string;
  /** The BOLT 11 invoice, for the QR code. */
  invoice: string;
  /** Who it pays: one recipient, the Lightning address with the largest split. */
  recipient: string;
  sats: number;
  /** When the invoice expires (ms). The code is hidden then. */
  expiresAt: number;
  /** The recipient can say when it is paid (LUD-21). */
  verifiable: boolean;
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
