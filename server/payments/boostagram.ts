/**
 * Keysend TLV records for a boost (bLIP-10 record 7629169: a JSON
 * "boostagram" the podcaster's app shows), plus a recipient's own customKey/customValue.
 */
import type { PaymentMeta } from '../../shared/payments.ts';
import type { ValueRecipient } from '../../src/lib/value.ts';
import type { TlvRecord } from './wallet.ts';

export const BOOSTAGRAM_TLV = 7629169;
export const APP_NAME = 'Sofa Podcasts';

export function hexUtf8(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface BoostagramInput {
  action: 'boost';
  meta: PaymentMeta;
  recipient: ValueRecipient;
  sats: number;
  totalSats: number;
  message?: string;
}

/**
 * The boostagram every keysend recipient (and any node operator on the way to them) can read.
 * Only what the listener chose to say and what the show itself publishes: the app's name, the
 * amounts, the message, the show's and the episode's titles (and that it is a boost). No feed
 * address, no guid of any kind, no ids: a private feed's subscriber token can hide in any of
 * those, however plain they look.
 */
export function boostagram(input: BoostagramInput): Record<string, unknown> {
  const record: Record<string, unknown> = {
    action: input.action,
    app_name: APP_NAME,
    value_msat: input.sats * 1000,
    value_msat_total: input.totalSats * 1000,
    podcast: input.meta.podcast,
    episode: input.meta.episode,
  };
  if (input.message) record.message = input.message;
  return record;
}

export function tlvRecords(input: BoostagramInput): TlvRecord[] {
  const records: TlvRecord[] = [{ type: BOOSTAGRAM_TLV, value: hexUtf8(JSON.stringify(boostagram(input))) }];
  const { customKey, customValue } = input.recipient;
  if (customKey && customValue !== undefined) records.push({ type: Number(customKey), value: hexUtf8(customValue) });
  return records;
}
