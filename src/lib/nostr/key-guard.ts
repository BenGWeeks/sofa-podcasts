/**
 * The last word on where the signed-in account's key may go. Asked as each REQ is about to be
 * sent on a socket (not when its filter was built): a relay that isn't one of the configured ones
 * (a fallback, Fountain's) never sees the account's key in an `authors` list. Who is signed in is
 * read then, from storage too, so a pairing saved by another window counts before its storage
 * event has come.
 */
import type { Filter } from 'nostr-tools';

/** Called just before a REQ: the filters to send on this relay, or null to send nothing. */
export type BeforeSend = (relay: string, filters: Filter[]) => Filter[] | null;

/** A relay address compared as an address: scheme and host lowercased, no trailing slash. */
export function relayKey(relay: string): string {
  try {
    const u = new URL(relay);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`.toLowerCase();
  } catch {
    return relay.trim().toLowerCase();
  }
}

export function keyGuard({ configured, keys }: { configured: () => readonly string[]; keys: () => readonly (string | null | undefined)[] }): BeforeSend {
  return (relay, filters) => {
    if (configured().some((r) => relayKey(r) === relayKey(relay))) return filters;
    const mine = new Set(keys().filter((k): k is string => typeof k === 'string' && k.length > 0).map((k) => k.toLowerCase()));
    if (!mine.size) return filters;
    const kept: Filter[] = [];
    for (const f of filters) {
      if (!f.authors) { kept.push(f); continue; }
      const authors = f.authors.filter((a) => !mine.has(a.toLowerCase()));
      if (authors.length) kept.push({ ...f, authors });
    }
    return kept.length ? kept : null;
  };
}

/** The signed-in key as saved now (any window's), read straight from storage; null if none. */
export function storedUserPubkey(storage: Pick<Storage, 'getItem'> | null | undefined, key: string): string | null {
  try {
    const raw = JSON.parse(storage?.getItem(key) ?? 'null') as { session?: { userPubkey?: unknown } } | null;
    return typeof raw?.session?.userPubkey === 'string' ? raw.session.userPubkey : null;
  } catch {
    return null;
  }
}
