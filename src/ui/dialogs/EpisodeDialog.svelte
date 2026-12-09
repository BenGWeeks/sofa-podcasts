<script lang="ts">
  import { untrack } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import { formatDate, formatDuration } from '../../lib/library/core.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { effectiveValue } from '../../lib/value.ts';
  import { openShow, playEpisode } from '../actions.ts';
  import Icon from '../parts/Icon.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'episode' }> } = $props();
  const { episode, show } = untrack(() => dialog);
  const value = effectiveValue(show?.value, episode.value);
  const lib = app.library;

  /** Up/Down scroll the notes until they reach an end, then move focus as usual. */
  function scrollNotes(e: KeyboardEvent) {
    const el = e.currentTarget as HTMLElement;
    const step = el.clientHeight * 0.6;
    if (e.key === 'ArrowDown' && el.scrollTop + el.clientHeight < el.scrollHeight - 2) { e.preventDefault(); el.scrollBy({ top: step, behavior: 'smooth' }); }
    else if (e.key === 'ArrowUp' && el.scrollTop > 0) { e.preventDefault(); el.scrollBy({ top: -step, behavior: 'smooth' }); }
  }
</script>

<Frame title={episode.title} wide>
  <p class="muted small">{show?.title ?? ''} · {formatDate(episode.pubDate)} · {formatDuration(episode.duration)}{episode.chaptersUrl ? ' · Chapters' : ''}{episode.transcripts.length ? ' · Transcript' : ''}{value ? ' · ⚡ Value for value' : ''}</p>
  <div class="row">
    <button class="btn primary" data-focusable data-autofocus onclick={() => playEpisode(episode, show)}><Icon name="play" />Play</button>
    <button class="btn" data-focusable onclick={() => { lib.addToQueue(episode, 'next'); app.toast('Playing next', 'ok'); }}><Icon name="queue" />Play next</button>
    <button class="btn" data-focusable onclick={() => { lib.addToQueue(episode); app.toast('Added to Up next', 'ok'); }}><Icon name="plus" />Add to end</button>
    {#if value}<button class="btn" data-focusable onclick={() => app.router.openDialog({ kind: 'boost', episode, show })}><Icon name="bolt" />Boost</button>{/if}
    <button class="btn" data-focusable onclick={() => app.router.openDialog({ kind: 'share', episode, show })}><Icon name="share" />Share</button>
    {#if show && app.router.current.screen.name !== 'show'}<button class="btn" data-focusable onclick={() => openShow(show.feedUrl, show.title, show.image)}>Go to show</button>{/if}
  </div>
  <!-- Long show notes scroll with the remote: the text block itself can take focus. -->
  <button class="notes" data-focusable aria-label="Show notes" onkeydown={scrollNotes}>{episode.description || 'No show notes.'}</button>
</Frame>

<style>
  .notes { white-space: pre-line; max-height: 36vh; overflow: auto; padding: 1.4rem; border-radius: var(--radius); background: var(--bg); color: var(--muted); font-size: 1.5rem; scrollbar-width: none; }
  .notes:focus { color: var(--fg); }
</style>
