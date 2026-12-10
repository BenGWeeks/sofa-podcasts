<script lang="ts">
  /** The "lyrics" view: the line being spoken, big, with the lines around it. */
  import { app } from '../../lib/app.svelte.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import { isArrow } from '../../lib/nav/keys.ts';
  import { SKIP_BACK, SKIP_FORWARD } from '../../lib/player/player.svelte.ts';
  const p = app.player;
  const i = $derived(p.cueIndex);
  const before = $derived(i > 0 ? p.cues.slice(Math.max(0, i - 2), i) : []);
  const current = $derived(i >= 0 ? p.cues[i] : undefined);
  const after = $derived(p.cues.slice(i + 1, i + 3));
  const speaker = $derived(current?.speaker);

  function key(e: KeyboardEvent) {
    if (!isArrow(e)) return; // Alt+Left is Back
    if (e.key === 'ArrowLeft') { e.preventDefault(); p.skip(-SKIP_BACK); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); p.skip(SKIP_FORWARD); }
  }
</script>

<section class="lyrics">
  <button class="stage" data-focusable data-autofocus onkeydown={key} onclick={() => p.toggle()} aria-label="Transcript. OK plays or pauses; left and right skip.">
    {#if p.transcript === 'loading'}
      <p class="now">Loading the transcript…</p>
    {:else if !p.cues.length}
      <p class="now">This episode has no transcript.</p>
    {:else}
      <div class="lines">
        {#each before as cue, n (i - before.length + n)}<p class="near">{cue.text}</p>{/each}
        {#if speaker}<p class="speaker">{speaker}</p>{/if}
        {#if current}
          {#key i}<p class="now">{current.text}</p>{/key}
        {:else}
          <p class="now dim">…</p>
        {/if}
        {#each after as cue, n (i + 1 + n)}<p class="near">{cue.text}</p>{/each}
      </div>
    {/if}
  </button>
  <footer class="small muted">
    <span>{p.episode?.title ?? ''} · {formatClock(p.position)}</span>
    <span>◀ {SKIP_BACK} s · OK {p.playing ? 'pause' : 'play'} · {SKIP_FORWARD} s ▶ · Back to return</span>
  </footer>
</section>

<style>
  .lyrics { position: fixed; inset: 0; z-index: 5; display: grid; grid-template-rows: 1fr auto; padding: 4rem 8rem 3rem; background: radial-gradient(90% 70% at 50% 45%, #1d252e, var(--bg)); }
  .stage { display: grid; place-items: center; border-radius: 2rem; }
  .stage:focus { outline: none; }
  .lines { display: grid; gap: 1.6rem; text-align: center; max-width: 80rem; }
  .near { font-family: var(--display); font-size: 2.4rem; color: rgba(241, 245, 248, 0.32); }
  .now { font-family: var(--display); font-size: 4.6rem; line-height: 1.15; font-weight: 600; animation: rise 240ms ease-out; }
  .dim { opacity: 0.4; }
  .speaker { font-size: var(--text-min); text-transform: uppercase; letter-spacing: 0.15em; color: var(--muted); margin-bottom: -1rem; }
  @keyframes rise { from { opacity: 0.2; transform: translateY(0.8rem); } to { opacity: 1; transform: none; } }
  footer { display: flex; justify-content: space-between; }
</style>
