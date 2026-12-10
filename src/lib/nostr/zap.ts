/**
 * The zap request (NIP-57, kind 9734) a QR boost sends when it can be a zap (ZAPS). It is signed
 * by the paired signer on the phone, never posted by this app: the recipient's Lightning address
 * gets it with the invoice request, and its server posts the zap receipt (kind 9735) to the relays
 * named here. The episode is named the NIP-73 way (`podcast:item:guid:`), as comments are.
 *
 * Anything missing or failing means no zap request, and the boost is a plain one: nothing here
 * throws, and nothing is signed unless a signer is paired and posting is approved.
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { cleanBoostMessage, type ZapTarget } from '../../../shared/payments.ts';

export const ZAP_REQUEST_KIND = 9734;
/** As server/payments/zap.ts allows. */
export const MAX_ZAP_RELAYS = 8;
/** How long the phone's signer has to sign before the boost goes as a plain one. */
export const ZAP_SIGN_TIMEOUT_MS = 45_000;

export interface ZapRequestInput {
  /** Who is zapped: the recipient's Nostr key (hex), from the server's zap target. */
  pubkey: string;
  sats: number;
  /** The boost message, the zap's content (cleaned as the server cleans it). */
  message: string;
  /** Where the receipt is posted: this app's relays (wss only). */
  relays: string[];
  episodeGuid?: string;
  showGuid?: string;
  /** Seconds. */
  createdAt: number;
}

const wss = (url: string): boolean => { try { return new URL(url).protocol === 'wss:'; } catch { return false; } };

/** null: no relay to name, or no valid key or amount (then there is no zap). */
export function zapRequest(input: ZapRequestInput): EventTemplate | null {
  const relays = [...new Set(input.relays.filter(wss))].slice(0, MAX_ZAP_RELAYS);
  if (!relays.length || !/^[0-9a-f]{64}$/.test(input.pubkey) || !Number.isInteger(input.sats) || input.sats < 1) return null;
  const tags: string[][] = [['relays', ...relays], ['amount', String(input.sats * 1000)], ['p', input.pubkey]];
  if (input.episodeGuid) tags.push(['i', `podcast:item:guid:${input.episodeGuid}`], ['k', 'podcast:item:guid']);
  if (input.showGuid) tags.push(['i', `podcast:guid:${input.showGuid}`], ['k', 'podcast:guid']);
  return { kind: ZAP_REQUEST_KIND, created_at: input.createdAt, tags, content: cleanBoostMessage(input.message) };
}

export interface ZapPlan {
  /** The ZAPS feature. */
  enabled: boolean;
  /** Who the server says a boost to this recipient would zap (null: not a zap). */
  target: ZapTarget | null;
  /** The Lightning address the boost pays (the one the button names). */
  address: string | undefined;
  /** A Nostr signer is paired, and posting from this account is approved. */
  paired: boolean;
  approved: boolean;
  relays: string[];
  sats: number;
  message: string;
  episodeGuid?: string;
  showGuid?: string;
  /** Milliseconds. */
  now: number;
}

/** The zap request to sign, or null: then the boost is a plain one. */
export function planZap(plan: ZapPlan): EventTemplate | null {
  if (!plan.enabled || !plan.paired || !plan.approved || !plan.target || !plan.address) return null;
  if (plan.target.address !== plan.address) return null;
  return zapRequest({ pubkey: plan.target.pubkey, sats: plan.sats, message: plan.message, relays: plan.relays, episodeGuid: plan.episodeGuid, showGuid: plan.showGuid, createdAt: Math.floor(plan.now / 1000) });
}

export type ZapSigner = (template: EventTemplate, options: { signal: AbortSignal }) => Promise<VerifiedEvent>;

/**
 * The signed zap request as JSON (what goes in the LNURL callback's `nostr`), or null: no plan,
 * the signer refused, took too long, signed something else, or `signal` was aborted (Back).
 */
export async function signZap(template: EventTemplate | null, sign: ZapSigner, { signal, timeoutMs = ZAP_SIGN_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string | null> {
  if (!template || signal?.aborted) return null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const signed = await Promise.race([
      sign(template, { signal: stop.signal }),
      new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('not signed')), { once: true })),
    ]);
    if (stop.signal.aborted) return null;
    // Exactly what was asked for, and nothing else.
    const same = signed.kind === template.kind && signed.created_at === template.created_at && signed.content === template.content
      && JSON.stringify(signed.tags) === JSON.stringify(template.tags);
    return same ? JSON.stringify(signed) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
