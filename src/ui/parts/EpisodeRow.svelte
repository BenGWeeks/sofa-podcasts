<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { formatDate, formatDuration, resumePosition } from '../../lib/library/core.ts';
  import type { Episode, Show } from '../../lib/types.ts';
  import { focusNeighbour } from '../../lib/nav/focus.ts';
  import { playEpisode, toggleQueue } from '../actions.ts';
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';

  let { episode, show, showTitle = false }: { episode: Episode; show?: Show; showTitle?: boolean } = $props();
  const lib = app.library;
  const progress = $derived(lib.progress[episode.id]);
  const isCurrent = $derived(app.player.episode?.id === episode.id);
  const fraction = $derived(resumePosition(progress) && progress && (progress.duration || episode.duration) ? progress.position / (progress.duration || episode.duration) : 0);
  const left = $derived(fraction > 0 ? formatDuration((progress!.duration || episode.duration) - progress!.position) + ' left' : formatDuration(episode.duration));
  const queued = $derived(lib.isQueued(episode.id));
  const theShow = $derived(show ?? lib.show(episode.showKey));
  let row: HTMLElement;

  function togglePlayed() {
    // Under New episodes a played episode leaves the list: the focus goes to the next one.
    const settle = focusNeighbour(row, 'ep-played-');
    lib.markPlayed(episode, !progress?.played);
    void settle();
  }
</script>

<article class="ep" bind:this={row} class:played={progress?.played}>
  <div class="thumb"><Artwork src={episode.image} title={episode.title} /></div>
  <div class="body">
    <div class="meta small">
      {#if showTitle && theShow}<span class="show">{theShow.title}</span> ·{/if}
      {[formatDate(episode.pubDate), left].filter(Boolean).join(' · ')}
      {#if episode.isVideo} · <span class="pill">Video</span>{/if}
      {#if progress?.played} · <span class="pill">Played</span>{/if}
      {#if isCurrent} · <span class="pill now">Now playing</span>{/if}
    </div>
    <h3 class="clamp2">{episode.title}</h3>
    {#if fraction > 0}<div class="progress"><i style:width="{Math.round(fraction * 100)}%"></i></div>{/if}
    <div class="row actions" data-focus-row>
      <button class="btn primary" data-focusable data-key="ep-play-{episode.id}" onclick={() => playEpisode(episode, theShow)}>
        <Icon name="play" />{fraction > 0 ? 'Resume' : 'Play'}
      </button>
      <button class="btn" class:on={queued} data-focusable data-key="ep-queue-{episode.id}" onclick={() => toggleQueue(episode)}>
        <Icon name={queued ? 'check' : 'queue'} />{queued ? 'In Up next' : 'Up next'}
      </button>
      <button class="btn" data-focusable data-key="ep-played-{episode.id}" onclick={togglePlayed}>
        <Icon name="check" />{progress?.played ? 'Mark unplayed' : 'Mark played'}
      </button>
      <button class="btn" data-focusable data-key="ep-more-{episode.id}" onclick={() => app.router.openDialog({ kind: 'episode', episode, show: theShow })}>
        <Icon name="more" />Details
      </button>
    </div>
  </div>
</article>

<style>
  .ep { display: grid; grid-template-columns: 10rem 1fr; gap: 2rem; padding: 1.6rem; border-radius: calc(var(--radius) + 0.4rem); background: var(--surface); }
  .ep:focus-within { background: var(--surface-2); }
  /* Buttons keep their shape on the lit row. */
  .ep:focus-within .btn:not(:focus) { background: var(--surface-3); }
  .played h3 { color: var(--muted); }
  .body { display: grid; gap: 0.8rem; align-content: start; min-width: 0; }
  .meta { color: var(--muted); }
  .show { color: var(--fg); font-weight: 600; }
  .now { background: var(--surface-3); color: var(--fg); }
  .actions { margin-top: 0.4rem; gap: 1rem; }
  .actions .btn { min-height: 3.8rem; font-size: 1.4rem; padding: 0.6rem 1.5rem; }
</style>
