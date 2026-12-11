/**
 * Home's rows from Nostr, named from what this TV already has: the shows and episodes in the
 * library (followed, opened lately, played, waiting in Up next). No key, and nothing asked of
 * anyone: a note's show guid and episode guid are only compared with these.
 */
import type { Episode, Show } from './types.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface LocalShow {
  show: Show;
  /** The guid notes name it by: its feed's podcast:guid, or a directory show's (listedShowGuid). */
  guid: string | undefined;
  episodes: readonly Episode[];
}

/** A note's show as the library has it, and its episode if the library has that too. */
export interface LocalHit {
  show: Show;
  episode?: Episode;
}

export interface LocalFinder {
  (showGuid: string, itemGuid: string): LocalHit | null;
  /** Every show the library has by this guid (any case): [] if none. */
  shows(showGuid: string): Show[];
}

/** One key per episode, as sameItemGuid matches them: the show guid in lower case, a UUID episode guid too. */
export function episodeKey(showGuid: string, itemGuid: string): string {
  return `${showGuid.toLowerCase()}\u0001${itemKey(itemGuid)}`;
}

/** An episode guid as sameItemGuid matches it: exactly, or a UUID in lower case. */
export function itemKey(itemGuid: string): string {
  return UUID.test(itemGuid) ? itemGuid.toLowerCase() : itemGuid;
}

/** Shaped like a podcast:guid (a UUID), as a note's show guid always is. */
export function isShowGuid(guid: string | undefined): guid is string {
  return !!guid && UUID.test(guid);
}

/** The one rule for "the same episode guid": exactly as the feed has it, or a UUID in any case (as comments ask for both). */
export function sameItemGuid(a: string, b: string): boolean {
  return a === b || (UUID.test(a) && a.toLowerCase() === b.toLowerCase());
}

/**
 * Find a note's show (by guid, in any case) and episode (by guid exactly as the feed has it; a
 * UUID in any case, as comments ask for both). Two shows with one guid (a public feed and a
 * private one, say): the first with the episode, else the first given.
 */
export function localFinder(shows: Iterable<LocalShow>): LocalFinder {
  const byGuid = new Map<string, LocalShow[]>();
  for (const s of shows) {
    if (!s.guid || !UUID.test(s.guid)) continue;
    const guid = s.guid.toLowerCase();
    const list = byGuid.get(guid);
    if (list) list.push(s); else byGuid.set(guid, [s]);
  }
  const find = (showGuid: string, itemGuid: string): LocalHit | null => {
    const list = byGuid.get(showGuid.toLowerCase());
    if (!list) return null;
    for (const s of list) {
      const episode = s.episodes.find((e) => sameItemGuid(itemGuid, e.guid));
      if (episode) return { show: s.show, episode };
    }
    return { show: list[0]!.show };
  };
  return Object.assign(find, { shows: (showGuid: string) => (byGuid.get(showGuid.toLowerCase()) ?? []).map((s) => s.show) });
}
