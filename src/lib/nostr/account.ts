/**
 * Whoever is signed in (paired), as their own Nostr profile (kind 0) says: a name and a picture
 * for the header. Read only, from the configured relays, about the signed-in key alone; at most
 * once a session per key, whatever the answer. Kept on this TV for a few keys, so the name shows
 * at once next time. Everything in it is the profile owner's own say-so, so it is cleaned like
 * any comment author: a short plain name, and a picture only from a public https address.
 */
import { nip19 } from 'nostr-tools';
import type { Event } from 'nostr-tools/pure';
import { eventShaped, plainName, signedEvent, type RelayReader } from './comments.ts';

export interface AccountProfile {
  /** display_name, else name ('' if neither). */
  name: string;
  /** Public https only; '' when there is none. */
  picture: string;
  /** The profile's created_at. */
  at: number;
}

/** The longest profile (its content) looked at, as for every other stranger's event. */
export const MAX_PROFILE_CHARS = 64_000;
/** A profile dated further ahead than this is someone's clock, or a trick: left out. */
export const PROFILE_FUTURE_S = 60;
/** How long the relays get to answer. */
export const PROFILE_WAIT_MS = 5000;
/** Events taken from one relay for this one question (a profile is replaceable: there should be one). */
const PER_RELAY = 4;
/** Characters taken from all relays for it. */
const MAX_CHARS = 400_000;
const MAX_PICTURE = 2048;

/** A host that is somebody's own network (or a name that spells out any address): never asked. */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.startsWith('[') || /^[\d.]+$/.test(h)) return false;
  if (/(^|\.)((nip|sslip|xip)\.io|(localtest|lvh)\.me)$/.test(h)) return false;
  return !/\.(local|localhost|lan|home|internal|intranet|private|corp|arpa|test|invalid|onion)$/.test(h);
}

/** https only (no data:, http:, credentials), on a public host; '' otherwise. The same rule as Sofa Market's shop pictures. */
export function accountPicture(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PICTURE) return '';
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && !u.username && !u.password && isPublicHost(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

/** npub1abcd…wxyz: enough to recognise, short enough for the header. */
export function shortNpub(pubkey: string): string {
  try {
    const n = nip19.npubEncode(pubkey);
    return `${n.slice(0, 10)}…${n.slice(-6)}`;
  } catch {
    return 'Your account';
  }
}

/** Their display name, else their name, else their key, shortened. */
export const accountName = (pubkey: string, profile: AccountProfile | null | undefined): string => profile?.name || shortNpub(pubkey);

/** A profile from a kind 0 event's content, or null. */
export function parseAccount(event: Event): AccountProfile | null {
  if (event.kind !== 0 || typeof event.content !== 'string' || event.content.length > MAX_PROFILE_CHARS) return null;
  let raw: unknown;
  try { raw = JSON.parse(event.content); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  return { name: plainName(m.display_name) || plainName(m.displayName) || plainName(m.name), picture: accountPicture(m.picture), at: event.created_at };
}

/**
 * The newest signed profile of `pubkey` the relays have, or null if they have none. Rejects if no
 * relay answered in full (so "none" is never said on too little).
 */
export async function fetchAccount(pubkey: string, { relays, reader, now = Math.floor(Date.now() / 1000), signal }: { relays: string[]; reader: RelayReader; now?: number; signal?: AbortSignal }): Promise<AccountProfile | null> {
  if (!relays.length) throw new Error('No relays to ask');
  const { events, complete } = await reader.query(relays, [{ kinds: [0], authors: [pubkey], limit: 1 }], { maxWaitMs: PROFILE_WAIT_MS, signal, maxEventsPerRelay: PER_RELAY, maxChars: MAX_CHARS });
  let newest: AccountProfile | null = null;
  const candidates = events.slice(0, PER_RELAY * relays.length)
    .filter((e) => eventShaped(e) && e.kind === 0 && e.pubkey === pubkey && e.created_at <= now + PROFILE_FUTURE_S)
    .sort((a, b) => b.created_at - a.created_at);
  for (const e of candidates) {
    if (!signedEvent(e)) continue;
    newest = parseAccount(e);
    if (newest) break;
  }
  if (!newest && !complete) throw new Error('No relay finished');
  return newest;
}

/** Kept for a key whose profile was looked for and not found. */
export interface NoProfile { miss: true }
export const NO_PROFILE: NoProfile = Object.freeze({ miss: true });
export type Kept = AccountProfile | NoProfile;
export const isProfile = (k: unknown): k is AccountProfile => typeof k === 'object' && k !== null && !('miss' in k);

/** At most this many keys' profiles are kept on the TV (someone who pairs as several people). */
export const MAX_ACCOUNTS = 4;
export const ACCOUNTS_KEY = 'sofa-podcasts:accounts';

export interface AccountStore { load(pubkey: string): Kept | null; save(pubkey: string, kept: Kept): void; forget(pubkey: string): void }

/** In localStorage, read back through the same rules: what is kept is never trusted more than what came. */
export function localAccountStore(storage: Pick<Storage, 'getItem' | 'setItem'>, key = ACCOUNTS_KEY): AccountStore {
  const all = (): Record<string, Record<string, unknown>> => {
    try { const v = JSON.parse(storage.getItem(key) ?? '{}') as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, Record<string, unknown>> : {}; } catch { return {}; }
  };
  return {
    load(pubkey) {
      const a = all()[pubkey];
      if (!a || typeof a !== 'object') return null;
      if (a.miss === true) return NO_PROFILE;
      return { name: plainName(a.name), picture: accountPicture(a.picture), at: Number(a.at) || 0 };
    },
    save(pubkey, kept) {
      const entries = Object.entries({ ...all(), [pubkey]: { ...kept, seen: Date.now() } })
        .sort(([, x], [, y]) => (Number(y.seen) || 0) - (Number(x.seen) || 0)).slice(0, MAX_ACCOUNTS);
      try { storage.setItem(key, JSON.stringify(Object.fromEntries(entries))); } catch { /* full: for this session only */ }
    },
    forget(pubkey) {
      const { [pubkey]: _, ...rest } = all();
      try { storage.setItem(key, JSON.stringify(rest)); } catch { /* unwritable: nothing more to do */ }
    },
  };
}
