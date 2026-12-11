/** Things several screens do. */
import type { PodcastSummary } from '../../shared/api.ts';
import { api } from '../lib/api.ts';
import { app } from '../lib/app.svelte.ts';
import type { Episode, Show } from '../lib/types.ts';
import type { NostrEpisode } from '../lib/nostr-home.svelte.ts';
import { sameItemGuid } from '../lib/nostr-local.ts';
import { comments } from './comments.ts';
import { nostrHome } from './nostr-home.ts';

export function playEpisode(episode: Episode, show?: Show, openPlayer = true): void {
  void app.player.play(episode, show);
  if (openPlayer && app.router.current.screen.name !== 'player') app.router.push({ name: 'player' });
}

export function openShow(feedUrl: string, title?: string, image?: string): void {
  app.router.push({ name: 'show', feedUrl, title, image });
}

/**
 * Open a search result or a chart entry (whose feed may still have to be found). It is in a
 * public directory, so its episodes may be asked about on Nostr (Settings → Nostr comments).
 */
export async function openSummary(r: PodcastSummary): Promise<void> {
  if (r.feedUrl) { comments.markListed(r.feedUrl, r.source, r.podcastGuid); openShow(r.feedUrl, r.title, r.image); return; }
  const from = app.router.current;
  try {
    const feedUrl = await api.feedUrl(r.itunesId ?? '');
    comments.markListed(feedUrl, r.source, r.podcastGuid);
    if (app.router.current === from) openShow(feedUrl, r.title, r.image);
  } catch (e) { app.toast(`Couldn’t open ${r.title}: ${(e as Error).message}`, 'error'); }
}

/**
 * An episode from Home's rows from Nostr: its show, then the episode itself, found in the show's
 * feed by its guid. Named by Podcast Index, the show is public (listed, as a directory show is);
 * one from the library keeps whatever it was (a show added by address stays so).
 * A note no one could name opens the note itself (OK there on the show, if the library has it).
 */
export async function openNostrEpisode(e: NostrEpisode, account?: string | null): Promise<void> {
  if (e.from === 'note') app.router.openDialog({ kind: 'nostr-note', episode: e, ...(account !== undefined ? { account } : {}) });
  else await openNostrShow(e, account);
}

/**
 * Its show, then the episode in it: the library's own copy for one the library named (it may be
 * one the feed has dropped since, still queued or part-played), else found in the feed.
 */
export async function openNostrShow(e: NostrEpisode, account?: string | null): Promise<void> {
  if (!e.feedUrl) return;
  const nostr = { episode: e, ...(account !== undefined ? { account } : {}) };
  if (e.from === 'index' || e.listed) comments.markListed(e.feedUrl, 'podcastindex', e.showGuid);
  openShow(e.feedUrl, e.showTitle, e.image);
  // The episode is opened only if its card could still be shown: its feed, as just read, may say
  // no to comments on it (then the card goes too), or comments were switched off meanwhile.
  // Every feed read tells the rows its no's itself (ui/nostr-home.ts). These cover a saved copy
  // (the library's, perhaps from an earlier session) that says no: kept the same way.
  const open = (episode: Episode, show: Show | undefined) => {
    if (show?.commentsOff || comments.publisherSaysNo(e.feedUrl)) { nostrHome.deny(e.showGuid); app.toast('The podcaster turned comments off for that show'); return; }
    if (episode.commentsOff) { nostrHome.deny(e.showGuid, e.itemGuid); app.toast('The podcaster turned comments off for that episode'); return; }
    if (!nostrHome.stillShown(e, account)) return;
    app.router.openDialog({ kind: 'episode', episode, show, nostr });
  };
  if (e.saved) { open(app.library.latest(e.saved.episode), e.saved.show); return; }
  const at = app.router.current;
  let parsed;
  try { parsed = await app.library.openShow(e.feedUrl); } catch { return; } // the show page says so
  if (app.router.current !== at || app.router.dialogs.length) return; // gone elsewhere meanwhile
  const episode = parsed.episodes.find((x) => sameItemGuid(e.itemGuid, x.guid));
  if (!episode) { app.toast(e.from === 'note' ? 'That episode isn’t in the show’s feed' : 'That episode isn’t in the show’s feed any more'); return; }
  open(episode, parsed.show);
}

export function toggleQueue(episode: Episode): void {
  if (app.library.isQueued(episode.id)) {
    app.library.removeFromQueue(episode.id);
    app.toast('Removed from Up next');
  } else {
    app.library.addToQueue(episode);
    app.toast(`Added to Up next: ${episode.title}`, 'ok');
  }
}

export function sats(n: number): string {
  return `${n.toLocaleString('en')} sat${n === 1 ? '' : 's'}`;
}
