<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { formatDuration } from '../../lib/library/core.ts';
  import { playEpisode } from '../actions.ts';
  import Artwork from '../parts/Artwork.svelte';
  import Icon from '../parts/Icon.svelte';
  const lib = app.library;
</script>

<section>
  <div class="row head"><h1>Up next</h1><span class="muted">{lib.queue.length ? `${lib.queue.length} episode${lib.queue.length === 1 ? '' : 's'}` : ''}</span></div>
  {#if lib.queue.length}
    <div class="list section">
      {#each lib.queue as episode, i (episode.id)}
        <div class="item">
          <span class="n">{i + 1}</span>
          <div class="art"><Artwork src={episode.image} title={episode.title} /></div>
          <div class="text">
            <div class="small muted">{lib.show(episode.showKey)?.title ?? ''} · {formatDuration(episode.duration)}</div>
            <div class="title clamp2">{episode.title}</div>
          </div>
          <div class="row">
            <button class="btn primary" data-focusable data-key="q-play-{episode.id}" onclick={() => { lib.removeFromQueue(episode.id); playEpisode(episode); }}><Icon name="play" />Play</button>
            <button class="btn" data-focusable data-key="q-up-{episode.id}" disabled={i === 0} onclick={() => lib.moveInQueue(episode.id, -1)} aria-label="Move up"><Icon name="up" /></button>
            <button class="btn" data-focusable data-key="q-down-{episode.id}" disabled={i === lib.queue.length - 1} onclick={() => lib.moveInQueue(episode.id, 1)} aria-label="Move down"><Icon name="down" /></button>
            <button class="btn" data-focusable data-key="q-rm-{episode.id}" onclick={() => lib.removeFromQueue(episode.id)} aria-label="Remove"><Icon name="remove" />Remove</button>
          </div>
        </div>
      {/each}
    </div>
  {:else}
    <div class="empty section">
      <h2>Nothing queued</h2>
      <p class="muted">Choose “Up next” on any episode. When an episode finishes, the next one here starts by itself.</p>
      <button class="btn primary" data-focusable data-autofocus onclick={() => app.router.tabTo({ name: 'home' })}>See new episodes</button>
    </div>
  {/if}
</section>

<style>
  .head { gap: 2rem; }
  .list { display: grid; gap: 1rem; }
  .item { display: grid; grid-template-columns: 3rem 7rem 1fr auto; gap: 1.8rem; align-items: center; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--surface); }
  .item:focus-within { background: var(--surface-2); }
  .n { font-family: var(--display); font-size: 2.2rem; color: var(--muted); text-align: center; }
  .title { font-weight: 650; font-size: 1.8rem; }
  .text { min-width: 0; }
</style>
