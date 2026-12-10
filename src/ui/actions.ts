/** Things several screens do. */
import type { PodcastSummary } from '../../shared/api.ts';
import { api } from '../lib/api.ts';
import { app } from '../lib/app.svelte.ts';
import type { Episode, Show } from '../lib/types.ts';

export function playEpisode(episode: Episode, show?: Show, openPlayer = true): void {
  void app.player.play(episode, show);
  if (openPlayer && app.router.current.screen.name !== 'player') app.router.push({ name: 'player' });
}

export function openShow(feedUrl: string, title?: string, image?: string): void {
  app.router.push({ name: 'show', feedUrl, title, image });
}

/** Open a search result or a chart entry (whose feed may still have to be found). */
export async function openSummary(r: PodcastSummary): Promise<void> {
  if (r.feedUrl) { openShow(r.feedUrl, r.title, r.image); return; }
  const from = app.router.current;
  try {
    const feedUrl = await api.feedUrl(r.itunesId ?? '');
    if (app.router.current === from) openShow(feedUrl, r.title, r.image);
  } catch (e) { app.toast(`Couldn’t open ${r.title}: ${(e as Error).message}`, 'error'); }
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
