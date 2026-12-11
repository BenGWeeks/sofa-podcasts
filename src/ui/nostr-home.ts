/** Home's rows from Nostr (read-only), wired to the app: see lib/nostr-home.svelte.ts. */
import { api } from '../lib/api.ts';
import { app } from '../lib/app.svelte.ts';
import { readRelays } from '../lib/comments.svelte.ts';
import { NostrHome } from '../lib/nostr-home.svelte.ts';
import { localFinder, sameItemGuid, type LocalShow } from '../lib/nostr-local.ts';
import { SocketReader } from '../lib/nostr/comments.ts';
import type { ParsedFeed } from '../lib/feed/parse.ts';
import type { Episode } from '../lib/types.ts';
import { comments } from './comments.ts';
import { ownKeyGuard } from './key-guard.ts';

/**
 * What the library has, to name notes by: the shows followed (first), then those opened lately
 * (one with no episode it can play included: its list is kept, empty), played or waiting in Up
 * next, each with the episodes the TV holds for it.
 */
export function libraryShows(): LocalShow[] {
  const lib = app.library;
  const episodes = new Map<string, Episode[]>();
  for (const e of lib.episodeIndex.values()) {
    const list = episodes.get(e.showKey);
    if (list) list.push(e); else episodes.set(e.showKey, [e]);
  }
  const keys = [...new Set([...lib.subscribedKeys, ...Object.keys(lib.episodes), ...episodes.keys()])];
  return keys.flatMap((key) => {
    const show = lib.show(key);
    return show ? [{ show, guid: show.podcastGuid || comments.listedGuid(key, show), episodes: episodes.get(key) ?? [] }] : [];
  });
}

/**
 * Does a copy the library holds of this feed's episode (by guid: sameItemGuid) say no to comments?
 * Its feed's list as read now (a read when its card was opened included), Up next and Continue
 * listening: after a restart a denied episode may be held only there, its feed's list not having
 * it. NostrHome asks for every feed the card's show may be on.
 */
export function heldEpisodeOff(feedUrl: string, itemGuid: string): boolean {
  const lib = app.library;
  const says = (x: Episode) => x.showKey === feedUrl && !!x.commentsOff && sameItemGuid(itemGuid, x.guid);
  return (lib.episodes[feedUrl] ?? []).some(says) || lib.queue.some(says) || [...lib.episodeIndex.values()].some(says);
}

export const nostrHome = new NostrHome({
  reader: new SocketReader(undefined, ownKeyGuard),
  readRelays: () => readRelays(app.config.nostrRelays),
  accountRelays: () => (app.relaysKnown ? [...app.config.nostrRelays] : []),
  pubkey: () => app.nostrPubkey,
  commentsOn: () => comments.enabled,
  ready: () => app.relaysKnown && app.library.loaded,
  local: () => localFinder(libraryShows()),
  canResolve: () => app.config.discovery === 'podcastindex' && app.sources.lightning,
  resolve: (guid, item, signal) => api.episodeByGuid(guid, item, signal),
  publisherOff: (feedUrl) => comments.publisherSaysNo(feedUrl),
  feedUnchecked: (feedUrl, itemGuid) => comments.feedUnchecked(feedUrl, itemGuid),
  episodeOff: (feedUrl, itemGuid) => heldEpisodeOff(feedUrl, itemGuid),
});

// Every feed read, however it was asked for (a show page, a card opened from Home, a refresh of
// the library), tells the rows its no's at once: kept even if no card is open, the reader went
// elsewhere meanwhile, or the episode a card is about isn't in the feed. By the feed's address,
// and by the guid notes name the show by (as libraryShows has it), if it has one.
export function learnFromRead(parsed: ParsedFeed): void {
  nostrHome.learnFeed(
    parsed.show.key,
    parsed.show.podcastGuid || comments.listedGuid(parsed.show.key, parsed.show),
    // The show's own no. (A feed too big to read whole is unchecked, not a no: comments.feedUnchecked.
    // Its no's still count: denials are kept for good, so a partial read never lifts one.)
    parsed.show.commentsOff === true,
    // Every item's no, past the episodes kept too (a parser's own list, else what it kept).
    parsed.deniedItems ?? parsed.episodes.filter((e) => e.commentsOff).map((e) => e.guid),
  );
}
app.library.whenRead(learnFromRead);
// The comments store's one gate (commentsGate) consults every no these rows keep, for every lookup.
comments.deniedElsewhere = (feedUrl, showGuid, itemGuid) => nostrHome.denies(feedUrl, showGuid, itemGuid);
