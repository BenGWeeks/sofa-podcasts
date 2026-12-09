<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import { SKIP_BACK, SKIP_FORWARD } from '../../lib/player/player.svelte.ts';
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';
  const p = app.player;
</script>

{#if p.episode}
  <footer class="mini">
    <div class="art"><Artwork src={p.artwork} title={p.episode.title} /></div>
    <div class="info">
      <div class="small muted">{p.show?.title ?? ''}{#if p.chapter?.title} · {p.chapter.title}{/if}</div>
      <div class="title">{p.episode.title}</div>
      <div class="progress"><i style:width="{p.duration ? (p.position / p.duration) * 100 : 0}%"></i></div>
    </div>
    <div class="small muted time">{formatClock(p.position)} / {formatClock(p.duration)}</div>
    <div class="row">
      <button class="btn" data-focusable data-key="mini-back" onclick={() => p.skip(-SKIP_BACK)} aria-label="Back 15 seconds"><Icon name="back15" />15</button>
      <button class="btn primary" data-focusable data-key="mini-play" onclick={() => p.toggle()} aria-label={p.playing ? 'Pause' : 'Play'}><Icon name={p.playing ? 'pause' : 'play'} /></button>
      <button class="btn" data-focusable data-key="mini-fwd" onclick={() => p.skip(SKIP_FORWARD)} aria-label="Forward 30 seconds">30<Icon name="fwd30" /></button>
      <button class="btn" data-focusable data-key="mini-open" onclick={() => app.router.push({ name: 'player' })}>Now playing</button>
    </div>
  </footer>
{/if}

<style>
  .mini { position: fixed; left: 0; right: 0; bottom: 0; height: 8.5rem; padding: 1.2rem 4rem; display: flex; gap: 2rem; align-items: center; background: linear-gradient(transparent, rgba(16, 12, 20, 0.94) 22%); backdrop-filter: blur(1rem); border-top: 0.1rem solid var(--line); z-index: 10; }
  .art { width: 6rem; flex: none; }
  .info { flex: 1; min-width: 0; display: grid; gap: 0.3rem; }
  .title { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .time { white-space: nowrap; }
</style>
