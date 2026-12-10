<script lang="ts">
  import { PAYMENTS } from '../../../shared/features.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { tocChapters } from '../../lib/feed/chapters.ts';
  import { formatClock } from '../../lib/library/core.ts';
  import { isArrow } from '../../lib/nav/keys.ts';
  import { SKIP_BACK, SKIP_FORWARD } from '../../lib/player/player.svelte.ts';
  import { effectiveValue } from '../../lib/value.ts';
  import Artwork from '../parts/Artwork.svelte';
  import Icon from '../parts/Icon.svelte';
  import type { CommentsState } from '../../lib/comments.svelte.ts';
  import { comments } from '../comments.ts';

  const p = app.player;
  /** An episode stays in Up next until it really plays: not counted again while it loads. */
  const upNext = $derived(app.library.queue.filter((e) => e.id !== p.episode?.id).length);
  const router = app.router;
  const video = $derived(!!p.episode?.isVideo);
  const value = $derived(PAYMENTS && p.episode ? effectiveValue(p.show?.value, p.episode.value) : undefined);
  const toc = $derived(tocChapters(p.chapters));
  const fraction = $derived(p.duration ? Math.min(1, p.position / p.duration) : 0);
  /** Comments from Nostr on what is playing (read-only): the count, and a way to read them. */
  let said = $state.raw<CommentsState | null>(null);
  $effect.pre(() => {
    if (!p.episode) { said = null; return; }
    // The library's latest copy, not the one the player kept: a feed read since may have said no.
    const latest = app.library.latest(p.episode);
    // In the latest read of its feed: only then may its own thread outweigh a show-wide no.
    const current = app.library.episodes[latest.showKey]?.some((e) => e === latest) ?? false;
    const handle = comments.open(latest, app.library.show(latest.showKey) ?? p.show, { current });
    said = handle.state;
    return handle.release;
  });

  // Video: the controls fade after a few seconds without a key press; any key brings them back.
  let controlsVisible = $state(true);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  function wake() {
    controlsVisible = true;
    clearTimeout(hideTimer);
    if (video) hideTimer = setTimeout(() => { if (p.playing) controlsVisible = false; }, 6000);
  }
  $effect(() => {
    void video; void p.playing;
    wake();
    window.addEventListener('keydown', wake, true);
    return () => { window.removeEventListener('keydown', wake, true); clearTimeout(hideTimer); };
  });

  function scrubKey(e: KeyboardEvent) {
    if (!isArrow(e)) return; // Alt+Left is Back
    if (e.key === 'ArrowLeft') { e.preventDefault(); p.skip(-SKIP_BACK); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); p.skip(SKIP_FORWARD); }
  }
</script>

{#if !p.episode}
  <section class="nothing">
    <h1>Nothing playing</h1>
    <button class="btn primary" data-focusable data-autofocus onclick={() => router.back()}>Back</button>
  </section>
{:else}
  <section class="np" class:video class:hidden={video && !controlsVisible}>
    {#if !video}
      <div class="backdrop" style:background-image={p.artwork ? `url("${p.artwork.replace(/"/g, '%22')}")` : 'none'}></div>
      <div class="cover">
        <Artwork src={p.artwork} title={p.episode.title} />
        {#if p.chapter?.title}<p class="chapter-tag">{p.chapter.title}</p>{/if}
      </div>
    {/if}
    <div class="panel">
      <p class="muted show">{p.show?.title ?? ''}</p>
      <h1 class="clamp2">{p.episode.title}</h1>
      {#if p.error}
        <div class="row"><p class="err">{p.error}</p>{#if upNext}<button class="btn" data-focusable data-key="np-skip" onclick={() => void p.playNextInQueue()}><Icon name="next" />Play next in Up next</button>{/if}</div>
      {:else if p.buffering}<p class="muted">Loading…</p>{/if}

      <button class="scrub" data-focusable data-key="np-scrub" onkeydown={scrubKey} onclick={() => p.toggle()} aria-label="Position: left goes back {SKIP_BACK} seconds, right forward {SKIP_FORWARD}">
        <span class="bar">
          <i style:width="{fraction * 100}%"></i>
          {#each toc as { chapter, index } (index)}
            {#if p.duration && chapter.startTime > 0}<b style:left="{(chapter.startTime / p.duration) * 100}%"></b>{/if}
          {/each}
        </span>
        <span class="times small"><span>{formatClock(p.position)}</span><span class="hint">◀ {SKIP_BACK} s · OK play/pause · {SKIP_FORWARD} s ▶</span><span>-{formatClock(Math.max(0, p.duration - p.position))}</span></span>
      </button>

      <!-- One row for the focus too: Down leaves it, Left and Right run along it. -->
      <div class="row transport" data-focus-row>
        <button class="btn round" data-focusable data-key="np-prev" onclick={() => p.previous()} aria-label="Previous chapter"><Icon name="prev" /></button>
        <button class="btn round" data-focusable data-key="np-back" onclick={() => p.skip(-SKIP_BACK)} aria-label="Back {SKIP_BACK} seconds"><Icon name="back15" /><span>{SKIP_BACK}</span></button>
        <button class="btn round big" data-focusable data-autofocus data-key="np-play" onclick={() => p.toggle()} aria-label={p.playing ? 'Pause' : 'Play'}><Icon name={p.playing ? 'pause' : 'play'} /></button>
        <button class="btn round" data-focusable data-key="np-fwd" onclick={() => p.skip(SKIP_FORWARD)} aria-label="Forward {SKIP_FORWARD} seconds"><span>{SKIP_FORWARD}</span><Icon name="fwd30" /></button>
        <button class="btn round" data-focusable data-key="np-next" onclick={() => void p.next()} aria-label={toc.length ? 'Next chapter' : 'Next in Up next'}><Icon name="next" /></button>
      </div>

      <div class="row extras">
        <button class="btn" data-focusable data-key="np-speed" onclick={() => p.cycleRate()}><Icon name="speed" />{p.rate}×</button>
        <button class="btn" data-focusable data-key="np-chapters" disabled={!toc.length} onclick={() => router.push({ name: 'chapters' })}><Icon name="chapters" />Chapters{toc.length ? ` (${toc.length})` : ''}</button>
        <button class="btn" data-focusable data-key="np-transcript" disabled={p.transcript === 'none' || p.transcript === 'error'} onclick={() => router.push({ name: 'transcript' })}><Icon name="transcript" />Transcript</button>
        <button class="btn" data-focusable data-key="np-queue" onclick={() => router.openTab({ name: 'library' })}><Icon name="queue" />Up next ({upNext})</button>
        {#if PAYMENTS}<button class="btn" data-focusable data-key="np-boost" disabled={!value} onclick={() => router.openDialog({ kind: 'boost', episode: p.episode!, show: p.show })}><Icon name="bolt" />Boost</button>{/if}
        <button class="btn" data-focusable data-key="np-share" onclick={() => router.openDialog({ kind: 'share', episode: p.episode!, show: p.show })}><Icon name="share" />Share</button>
        {#if said && (said.status === 'loading' || said.status === 'ready' || said.status === 'ready-partial' || said.status === 'failed')}<button class="btn" data-focusable data-key="np-comments" disabled={!said.comments.length} onclick={() => router.openDialog({ kind: 'episode', episode: p.episode!, show: p.show, focus: 'comments' })}><Icon name="comments" />Comments{said.comments.length ? ` (${said.comments.length})` : ''}</button>{/if}
      </div>
    </div>
  </section>
{/if}

<style>
  .nothing { display: grid; gap: 2rem; justify-items: start; padding: 6rem; }
  .np { position: fixed; inset: 0; display: grid; grid-template-columns: 40rem 1fr; gap: 5rem; align-items: center; padding: 5rem 6rem; z-index: 5; transition: opacity 250ms ease; }
  .backdrop { position: absolute; inset: -6rem; background-size: cover; background-position: center; filter: blur(5rem) saturate(1.3) brightness(0.35); z-index: -1; }
  .np::before { content: ''; position: absolute; inset: 0; z-index: -1; background: radial-gradient(80% 80% at 30% 40%, transparent, rgba(15, 18, 22, 0.82)); }
  .cover { display: grid; gap: 1.4rem; }
  .cover :global(.art) { box-shadow: 0 3rem 8rem rgba(0, 0, 0, 0.6); border-radius: 1.6rem; }
  .chapter-tag { font-family: var(--display); font-size: 2rem; color: var(--muted); }
  .panel { display: grid; gap: 1.8rem; align-content: center; min-width: 0; }
  .show { font-size: 2rem; }
  h1 { font-size: 3.6rem; }
  .err { color: var(--danger); }
  .panel > .row { gap: 1.2rem 1.4rem; }
  .scrub { display: grid; gap: 0.8rem; padding: 1.2rem; margin: 0 -1.2rem; border-radius: var(--radius); }
  .bar { position: relative; height: 0.8rem; border-radius: 1rem; background: rgba(255, 255, 255, 0.18); }
  .bar i { position: absolute; inset: 0 auto 0 0; background: var(--lime); border-radius: inherit; }
  .bar b { position: absolute; top: -0.3rem; width: 0.3rem; height: 1.4rem; background: var(--fg); opacity: 0.55; }
  .scrub:focus .bar { height: 1.2rem; }
  .times { display: flex; justify-content: space-between; color: var(--muted); }
  .hint { opacity: 0; transition: opacity 150ms; }
  .scrub:focus .hint { opacity: 1; color: var(--fg); }
  .transport { gap: 1rem; flex-wrap: nowrap; }
  .round { min-width: 5.6rem; padding-inline: 1.6rem; justify-content: center; }
  .big { min-width: 8rem; min-height: 6.4rem; }
  .big :global(.icon) { width: 3rem; height: 3rem; }
  .extras .btn { font-size: 1.45rem; }
  .btn:disabled { opacity: 0.4; }
  /* Video: the picture fills the screen; the controls sit along the bottom. */
  .video { grid-template-columns: 1fr; align-items: end; padding: 0 6rem 4rem; background: linear-gradient(transparent 45%, rgba(0, 0, 0, 0.85)); }
  .video .panel { gap: 1.2rem; }
  .video h1 { font-size: 3rem; }
  .hidden { opacity: 0; }
</style>
