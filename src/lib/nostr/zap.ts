/**
 * The zap request (NIP-57, kind 9734) a QR boost sends when it can be a zap (ZAPS). It is signed
 * by the paired signer on the phone, never posted by this app: the recipient's Lightning address
 * gets it with the invoice request, and its server posts the zap receipt (kind 9735) to the relays
 * named here. Everything in it becomes public with the receipt, so it names only what may be:
 * relays without logins or tokens, and the episode the NIP-73 way only through the same public-id
 * checks comments use (publicShowGuid, then publicGuid).
 *
 * Anything missing or failing means no zap request, and the boost is a plain one: nothing here
 * throws, and nothing is signed unless a signer is paired and posting is approved.
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { cleanBoostMessage, isZapPodcastId, publicZapRelay, type ZapTarget } from '../../../shared/payments.ts';
import { publicGuid, publicShowGuid } from '../public-links.ts';
import type { Episode, Show } from '../types.ts';
import { PhoneNotAnswering } from './client.ts';
import { NIP46_TIMEOUT_MS } from './signer.ts';

export const ZAP_REQUEST_KIND = 9734;
/** As server/payments/zap.ts allows. */
export const MAX_ZAP_RELAYS = 8;
/**
 * How long the phone's signer has to sign before the boost goes as a plain one: a little past the
 * signer's own request timeout, so that one ends first and marks the account "Phone not answering".
 */
export const ZAP_SIGN_TIMEOUT_MS = NIP46_TIMEOUT_MS + 2_000;

export interface ZapIds {
  /** The episode's guid, as it may be said in public. */
  episodeGuid?: string;
  /** The show's podcast:guid (a UUID, lower case). */
  showGuid?: string;
}

/**
 * The episode's and the show's ids for a zap, as comments name them. Only for a show known to be
 * public (`isPublicShow`: the comments' check, a public directory or turned on past the warning),
 * for every address the show goes by: a feed added by address may be a private one whose ids are
 * the listener's own. Then only with the show's public podcast:guid (episode guids are reused),
 * and only ids that may be said in public. Anything less: no ids at all.
 */
export function publicZapIds(episode: Episode, show: Show | undefined, isPublicShow: (showKey: string) => boolean): ZapIds {
  const keys = [...new Set([episode.showKey, show?.key].filter((k): k is string => !!k))];
  if (!keys.length || !keys.every((k) => isPublicShow(k))) return {};
  const showGuid = publicShowGuid(episode, show)?.toLowerCase();
  const episodeGuid = showGuid ? publicGuid(episode, show) : undefined;
  return { ...(showGuid ? { showGuid } : {}), ...(episodeGuid ? { episodeGuid } : {}) };
}

/**
 * The ids to sign: those disclosed when OK was pressed, less any whose permission has gone since
 * (`now`). Never more: an id that turned public after OK was not shown, so it isn't named. An
 * episode's id only with its show's.
 */
export function narrowZapIds(disclosed: ZapIds, now: ZapIds): ZapIds {
  const showGuid = disclosed.showGuid && disclosed.showGuid === now.showGuid ? disclosed.showGuid : undefined;
  const episodeGuid = showGuid && disclosed.episodeGuid && disclosed.episodeGuid === now.episodeGuid ? disclosed.episodeGuid : undefined;
  return { ...(showGuid ? { showGuid } : {}), ...(episodeGuid ? { episodeGuid } : {}) };
}

export interface ZapRequestInput extends ZapIds {
  /** Who is zapped: the recipient's Nostr key (hex), from the server's zap target. */
  pubkey: string;
  sats: number;
  /** The boost message, the zap's content (cleaned as the server cleans it). */
  message: string;
  /** Where the receipt is posted: this app's relays, named only as publicZapRelay allows. */
  relays: string[];
  /** Seconds. */
  createdAt: number;
}

/** null: no relay to name, or no valid key or amount (then there is no zap). */
export function zapRequest(input: ZapRequestInput): EventTemplate | null {
  const relays = [...new Set(input.relays.map(publicZapRelay).filter((r): r is string => !!r))].slice(0, MAX_ZAP_RELAYS);
  if (!relays.length || !/^[0-9a-f]{64}$/.test(input.pubkey) || !Number.isInteger(input.sats) || input.sats < 1) return null;
  const tags: string[][] = [['relays', ...relays], ['amount', String(input.sats * 1000)], ['p', input.pubkey]];
  const item = input.episodeGuid ? `podcast:item:guid:${input.episodeGuid}` : '';
  const podcast = input.showGuid ? `podcast:guid:${input.showGuid}` : '';
  if (isZapPodcastId('podcast:item:guid', item)) tags.push(['i', item], ['k', 'podcast:item:guid']);
  if (isZapPodcastId('podcast:guid', podcast)) tags.push(['i', podcast], ['k', 'podcast:guid']);
  return { kind: ZAP_REQUEST_KIND, created_at: input.createdAt, tags, content: cleanBoostMessage(input.message) };
}

export interface ZapPlan extends ZapIds {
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
  /** Milliseconds. */
  now: number;
}

/** The zap request to sign, or null: then the boost is a plain one. */
export function planZap(plan: ZapPlan): EventTemplate | null {
  if (!plan.enabled || !plan.paired || !plan.approved || !plan.target || !plan.address) return null;
  if (plan.target.address !== plan.address) return null;
  return zapRequest({ pubkey: plan.target.pubkey, sats: plan.sats, message: plan.message, relays: plan.relays, episodeGuid: plan.episodeGuid, showGuid: plan.showGuid, createdAt: Math.floor(plan.now / 1000) });
}

/** Said before the first zap: exactly what this zap makes public. */
export function zapDisclosure(template: EventTemplate): string {
  const parts = ['your account', 'the amount'];
  if (template.content) parts.push('your message');
  const named = (prefix: string) => template.tags.some((t) => t[0] === 'i' && t[1]!.startsWith(prefix));
  if (named('podcast:item:guid:')) parts.push('this episode');
  else if (named('podcast:guid:')) parts.push('this show');
  return `Public on Nostr: ${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.`;
}

/** The ids a zap request (or its template) names. */
export function zapIdsOf(template: Pick<EventTemplate, 'tags'>): ZapIds {
  const id = (prefix: string) => template.tags.find((t) => t[0] === 'i' && t[1]?.startsWith(prefix))?.[1]?.slice(prefix.length);
  const showGuid = id('podcast:guid:'), episodeGuid = id('podcast:item:guid:');
  return { ...(showGuid ? { showGuid } : {}), ...(episodeGuid ? { episodeGuid } : {}) };
}

/** Does `signed` name only ids `allowed` names too (each the same)? */
export function idsWithin(signed: ZapIds, allowed: ZapIds): boolean {
  return (!signed.showGuid || signed.showGuid === allowed.showGuid) && (!signed.episodeGuid || signed.episodeGuid === allowed.episodeGuid);
}

/** What a zap makes public, by kind: the notice is said again whenever a zap would first make a kind public. */
export type ZapCategory = 'account+amount' | 'message' | 'show' | 'episode';

export function zapCategories(template: EventTemplate): ZapCategory[] {
  const ids = zapIdsOf(template);
  return ['account+amount', ...(template.content ? ['message' as const] : []), ...(ids.showGuid ? ['show' as const] : []), ...(ids.episodeGuid ? ['episode' as const] : [])];
}

export type ZapSigner = (template: EventTemplate, options: { signal: AbortSignal }) => Promise<VerifiedEvent>;

/**
 * What one attempt to sign a zap came to. `zap`: the signed zap request as JSON (what goes in the
 * LNURL callback's `nostr`), or null: no plan, the signer refused, took too long, signed something
 * else, or `signal` was aborted (Back). `noAnswer`: null because the phone never answered (this
 * attempt timed out), not because it said no; said of this attempt only, whatever came before.
 */
export interface ZapSigning { zap: string | null; noAnswer: boolean }

export async function signZap(template: EventTemplate | null, sign: ZapSigner, { signal, timeoutMs = ZAP_SIGN_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ZapSigning> {
  const none = (noAnswer = false): ZapSigning => ({ zap: null, noAnswer });
  if (!template || signal?.aborted) return none();
  const stop = new AbortController();
  let late = false;
  const timer = setTimeout(() => { late = true; stop.abort(); }, timeoutMs);
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const signed = await Promise.race([
      sign(template, { signal: stop.signal }),
      new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('not signed')), { once: true })),
    ]);
    if (stop.signal.aborted) return none(late && !signal?.aborted);
    // Exactly what was asked for, and nothing else.
    const same = signed.kind === template.kind && signed.created_at === template.created_at && signed.content === template.content
      && JSON.stringify(signed.tags) === JSON.stringify(template.tags);
    if (!same) return none();
    // The event's own fields only, in NIP-01's order: the server takes exactly this form.
    const { id, pubkey, created_at, kind, tags, content, sig } = signed;
    return { zap: JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }), noAnswer: false };
  } catch (e) {
    // Back is never "didn't answer"; the wait running out, or the signer's own, is.
    return none(!signal?.aborted && (late || e instanceof PhoneNotAnswering));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
