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
  senderName?: string;
  /** Shared by every split of one boost, so the podcaster can group them. */
  boostId: string;
  appVersion: string;
  now: number;
}

/** A podcast:guid (a UUID, public by design). */
const PODCAST_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An episode guid that is a plain identifier, not an address: a URL (which can carry a private
 * feed's token) or anything with a query is left out.
 */
const PLAIN_ID = /^[A-Za-z0-9._:@-]{1,200}$/;
const publicEpisodeGuid = (guid: string | undefined) => (guid && PLAIN_ID.test(guid) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(guid) && !/token|key|auth|secret/i.test(guid) ? guid : undefined);

/**
 * The boostagram every keysend recipient (and any node operator on the way to them) can read.
 * Never the feed's address or anything else that can carry a private feed's token: only the
 * podcast's public GUID and a plain episode guid.
 */
export function boostagram(input: BoostagramInput): Record<string, unknown> {
  const { meta } = input;
  const record: Record<string, unknown> = {
    action: input.action,
    app_name: APP_NAME,
    app_version: input.appVersion,
    value_msat: input.sats * 1000,
    value_msat_total: input.totalSats * 1000,
    podcast: meta.podcast,
    episode: meta.episode,
    name: input.recipient.name,
    ts: Math.max(0, Math.floor(meta.timestampSeconds ?? 0)),
    boost_uuid: input.boostId,
    time: new Date(input.now).toISOString(),
  };
  if (meta.podcastGuid && PODCAST_GUID.test(meta.podcastGuid)) record.guid = meta.podcastGuid;
  const episodeGuid = publicEpisodeGuid(meta.episodeGuid);
  if (episodeGuid) record.episode_guid = episodeGuid;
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
