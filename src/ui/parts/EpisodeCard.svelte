<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { formatDuration } from '../../lib/library/core.ts';
  import type { Episode } from '../../lib/types.ts';
  import { playEpisode } from '../actions.ts';
  import Artwork from './Artwork.svelte';

  let { episode }: { episode: Episode } = $props();
  const progress = $derived(app.library.progress[episode.id]);
  const show = $derived(app.library.show(episode.showKey));
  const duration = $derived(progress?.duration || episode.duration);
</script>

<button class="card" data-focusable data-key="card-{episode.id}" onclick={() => playEpisode(episode, show)}>
  <Artwork src={episode.image} title={episode.title} />
  <span class="title clamp2">{episode.title}</span>
  <span class="sub small">{show?.title ?? ''}</span>
  {#if progress && duration}
    <div class="progress"><i style:width="{Math.round((progress.position / duration) * 100)}%"></i></div>
    <span class="small muted">{formatDuration(duration - progress.position)} left</span>
  {/if}
</button>

<style>
  .card { width: 17rem; flex: none; display: grid; gap: 0.6rem; padding: 0.8rem; border-radius: calc(var(--radius) + 0.5rem); align-content: start; }
  .card:focus { background: var(--surface); transform: scale(1.05); }
  .title { font-weight: 650; line-height: 1.2; }
  .sub { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
