/** Things several screens do. */
import { app } from '../lib/app.svelte.ts';
import type { Episode, Show } from '../lib/types.ts';

export function playEpisode(episode: Episode, show?: Show, openPlayer = true): void {
  void app.player.play(episode, show);
  if (openPlayer && app.router.current.screen.name !== 'player') app.router.push({ name: 'player' });
}

export function openShow(feedUrl: string, title?: string, image?: string): void {
  app.router.push({ name: 'show', feedUrl, title, image });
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
