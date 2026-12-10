<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import { SKIP_BACK, SKIP_FORWARD } from '../../lib/player/player.svelte.ts';
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';
  import SkipIcon from './SkipIcon.svelte';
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
      <button class="btn skip" data-focusable data-key="mini-back" onclick={() => p.skip(-SKIP_BACK)} aria-label="Back {SKIP_BACK} seconds"><SkipIcon dir="back" seconds={SKIP_BACK} size="3.64rem" /></button>
      <button class="btn primary" data-focusable data-key="mini-play" onclick={() => p.toggle()} aria-label={p.playing ? 'Pause' : 'Play'}><Icon name={p.playing ? 'pause' : 'play'} /></button>
      <button class="btn skip" data-focusable data-key="mini-fwd" onclick={() => p.skip(SKIP_FORWARD)} aria-label="Forward {SKIP_FORWARD} seconds"><SkipIcon dir="forward" seconds={SKIP_FORWARD} size="3.64rem" /></button>
      <button class="btn" data-focusable data-key="mini-open" onclick={() => app.router.push({ name: 'player' })}>Now playing</button>
    </div>
  </footer>
{/if}

<style>
  .mini { position: fixed; left: 0; right: 0; bottom: 0; height: 8.5rem; padding: 1.2rem 4rem; display: flex; gap: 2rem; align-items: center; background: linear-gradient(transparent, rgba(15, 18, 22, 0.95) 22%); backdrop-filter: blur(1rem); z-index: 10; }
  .art { width: 6rem; flex: none; }
  .info { flex: 1; min-width: 0; display: grid; gap: 0.3rem; }
  .title { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .time { white-space: nowrap; }
  .skip { padding: 0.4rem 1.2rem; }
</style>
