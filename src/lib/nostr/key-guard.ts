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

/**
 * A relay endpoint, compared exactly: only the scheme and host are lowercased, a default port
 * (443 for wss, 80 for ws) dropped, and no path counted as "/". The path (trailing slashes too)
 * and the query are kept as written: wss://nos.lol// is not wss://nos.lol/.
 */
export function relayKey(relay: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(relay.trim());
  if (!m) return relay.trim();
  const scheme = m[1]!.toLowerCase();
  const at = m[2]!.lastIndexOf('@');
  const user = at >= 0 ? m[2]!.slice(0, at + 1) : '';
  let host = m[2]!.slice(at + 1).toLowerCase();
  if ((scheme === 'wss' && host.endsWith(':443')) || (scheme === 'ws' && host.endsWith(':80'))) host = host.slice(0, host.lastIndexOf(':'));
  const rest = m[3]!.startsWith('/') ? m[3]! : `/${m[3]!}`;
  return `${scheme}://${user}${host}${rest}`;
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

/**
 * Every account's key paired as saved now (any window's): the signed-in one and the others
 * (client.ts, `accounts`). None of them is for a relay that isn't a configured one.
 */
export function storedUserPubkeys(storage: Pick<Storage, 'getItem'> | null | undefined, key: string): string[] {
  try {
    const raw = JSON.parse(storage?.getItem(key) ?? 'null') as { session?: { userPubkey?: unknown }; accounts?: { session?: { userPubkey?: unknown } }[] } | null;
    const all = [raw?.session?.userPubkey, ...(Array.isArray(raw?.accounts) ? raw.accounts.map((a) => a?.session?.userPubkey) : [])];
    return all.filter((k): k is string => typeof k === 'string');
  } catch {
    return [];
  }
}
