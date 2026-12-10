<script lang="ts">
  /**
   * The bar along the bottom while something plays. Its buttons are the remote's media keys, in
   * the SofaBaton U1's order and shapes: Rewind, Play/Pause, Fast forward, Stop. The artwork and
   * title are one button that opens Now Playing.
   */
  import { tick } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import { focusContent, focusInitial, topScope } from '../../lib/nav/focus.ts';
  import { SKIP_BACK, SKIP_FORWARD } from '../../lib/player/player.svelte.ts';
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';
  const p = app.player;

  /** As the remote's Stop: the bar goes with the episode, so the focus goes to the page (not the menu). */
  async function stop() {
    p.stop();
    await tick();
    const page = topScope().querySelector<HTMLElement>('main');
    if (!page || focusContent(page) !== 'done') focusInitial(topScope());
  }
</script>

{#if p.episode}
  <footer class="mini">
    <button class="btn open" data-focusable data-key="mini-open" aria-label="Open Now Playing" onclick={() => app.router.push({ name: 'player' })}>
      <span class="art"><Artwork src={p.artwork} title={p.episode.title} /></span>
      <span class="info">
        <span class="small muted show">{p.show?.title ?? ''}{#if p.chapter?.title} · {p.chapter.title}{/if}</span>
        <span class="title">{p.episode.title}</span>
        <span class="progress"><i style:width="{p.duration ? (p.position / p.duration) * 100 : 0}%"></i></span>
      </span>
    </button>
    <div class="small muted time">{formatClock(p.position)} / {formatClock(p.duration)}</div>
    <div class="row keys">
      <button class="btn media" data-focusable data-key="mini-back" onclick={() => p.skip(-SKIP_BACK)} aria-label="Back {SKIP_BACK} seconds"><Icon name="rew" /></button>
      <button class="btn media primary" data-focusable data-key="mini-play" onclick={() => p.toggle()} aria-label={p.playing ? 'Pause' : 'Play'}><Icon name={p.playing ? 'remotePause' : 'remotePlay'} /></button>
      <button class="btn media" data-focusable data-key="mini-fwd" onclick={() => p.skip(SKIP_FORWARD)} aria-label="Forward {SKIP_FORWARD} seconds"><Icon name="ff" /></button>
      <button class="btn media" data-focusable data-key="mini-stop" onclick={stop} aria-label="Stop"><Icon name="stop" /></button>
    </div>
  </footer>
{/if}

<style>
  .mini { position: fixed; left: 0; right: 0; bottom: 0; height: 8.5rem; padding: 1.2rem 4rem; display: flex; gap: 2rem; align-items: center; background: linear-gradient(transparent, rgba(15, 18, 22, 0.95) 22%); backdrop-filter: blur(1rem); z-index: 10; }
  /* The open button: as wide as there is room, artwork then the title; a plain row until focused. */
  .open { flex: 1; min-width: 0; gap: 1.6rem; padding: 0.5rem 2rem 0.5rem 0.5rem; border-radius: var(--radius); background: transparent; text-align: left; font-weight: inherit; }
  .art { width: 6rem; flex: none; display: block; }
  .info { flex: 1; min-width: 0; display: grid; gap: 0.3rem; }
  .show, .title { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .title { font-weight: 650; }
  .open:focus .muted { color: inherit; }
  .progress { display: block; }
  .time { white-space: nowrap; }
  .keys { flex-wrap: nowrap; }
  /* At least the size the skip buttons were (3.64rem symbols), each the same. */
  .media { min-width: 6.4rem; min-height: 4.6rem; padding: 0.8rem 1.6rem; justify-content: center; }
  .media :global(.icon) { width: 2.6rem; height: 2.6rem; }
</style>
