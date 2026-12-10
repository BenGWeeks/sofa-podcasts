/**
 * Keysend TLV records for a boost or a stream payment (bLIP-10 record 7629169: a JSON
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
  action: 'boost' | 'stream';
  meta: PaymentMeta;
  recipient: ValueRecipient;
  sats: number;
  totalSats: number;
  message?: string;
  senderName?: string;
  /** Shared by every split of one boost, so the podcaster can group them. */
  boostId: string;
  appVersion: string;
  now: number;
}

export function boostagram(input: BoostagramInput): Record<string, unknown> {
  const { meta } = input;
  const record: Record<string, unknown> = {
    action: input.action,
    app_name: APP_NAME,
    app_version: input.appVersion,
    value_msat: input.sats * 1000,
    value_msat_total: input.totalSats * 1000,
    url: meta.feedUrl,
    podcast: meta.podcast,
    episode: meta.episode,
    name: input.recipient.name,
    ts: Math.max(0, Math.floor(meta.timestampSeconds ?? 0)),
    boost_uuid: input.boostId,
    time: new Date(input.now).toISOString(),
  };
  if (meta.podcastGuid) record.guid = meta.podcastGuid;
  if (meta.episodeGuid) record.episode_guid = meta.episodeGuid;
  if (meta.speed) record.speed = String(meta.speed);
  if (input.message) record.message = input.message;
  if (input.senderName) record.sender_name = input.senderName;
  return record;
}

export function tlvRecords(input: BoostagramInput): TlvRecord[] {
  const records: TlvRecord[] = [{ type: BOOSTAGRAM_TLV, value: hexUtf8(JSON.stringify(boostagram(input))) }];
  const { customKey, customValue } = input.recipient;
  if (customKey && customValue !== undefined) records.push({ type: Number(customKey), value: hexUtf8(customValue) });
  return records;
}
