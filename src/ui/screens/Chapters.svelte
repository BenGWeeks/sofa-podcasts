<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import { tocChapters } from '../../lib/feed/chapters.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import Artwork from '../parts/Artwork.svelte';
  const p = app.player;
  const list = $derived(tocChapters(p.chapters));
  function go(start: number) {
    p.seekTo(start);
    if (!p.playing) void p.resume();
    app.router.back();
  }
</script>

<section>
  <h1>Chapters</h1>
  <p class="muted">{p.episode?.title ?? ''}</p>
  <div class="list section">
    {#each list as { chapter, index } (index)}
      <button class="ch" class:current={index === p.chapterIndex} data-focusable data-key="ch-{index}" data-autofocus={index === p.chapterIndex ? '' : undefined} onclick={() => go(chapter.startTime)}>
        <span class="time">{formatClock(chapter.startTime)}</span>
        <span class="thumb">{#if chapter.img}<Artwork src={chapter.img} title={chapter.title} />{/if}</span>
        <span class="title">{chapter.title || `Chapter ${index + 1}`}</span>
        {#if index === p.chapterIndex}<span class="pill now">Playing</span>{/if}
      </button>
    {/each}
  </div>
</section>

<style>
  .list { display: grid; gap: 0.8rem; max-width: 90rem; }
  .ch { display: grid; grid-template-columns: 8rem 5rem 1fr auto; gap: 2rem; align-items: center; padding: 1rem 1.6rem; border-radius: var(--radius); background: var(--surface); }
  .ch:focus { background: var(--surface-2); transform: scale(1.02); }
  .current .title { color: var(--accent); }
  .time { font-variant-numeric: tabular-nums; color: var(--muted); }
  .title { font-size: 1.9rem; font-weight: 600; }
  .now { background: var(--accent); color: var(--accent-ink); }
</style>
