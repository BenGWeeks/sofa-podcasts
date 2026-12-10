/** Things several screens do. */
import type { PodcastSummary } from '../../shared/api.ts';
import { api } from '../lib/api.ts';
import { app } from '../lib/app.svelte.ts';
import type { Episode, Show } from '../lib/types.ts';
import type { NostrEpisode } from '../lib/nostr-home.svelte.ts';
import { comments } from './comments.ts';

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
 * An episode from Home's rows from Nostr: its show (Podcast Index named it, so it is public),
 * then the episode itself, found in the show's feed by its guid.
 */
export async function openNostrEpisode(e: NostrEpisode): Promise<void> {
  comments.markListed(e.feedUrl, 'podcastindex', e.showGuid);
  openShow(e.feedUrl, e.showTitle, e.image);
  const at = app.router.current;
  let parsed;
  try { parsed = await app.library.openShow(e.feedUrl); } catch { return; } // the show page says so
  if (app.router.current !== at || app.router.dialogs.length) return; // gone elsewhere meanwhile
  const episode = parsed.episodes.find((x) => x.guid === e.itemGuid);
  if (!episode) { app.toast('That episode isn’t in the show’s feed any more'); return; }
  app.router.openDialog({ kind: 'episode', episode, show: parsed.show });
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
