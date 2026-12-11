<script lang="ts">
  import { untrack } from 'svelte';
  import { QR_BOOSTS, WALLET } from '../../../shared/features.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { formatDate, formatDuration } from '../../lib/library/core.ts';
  import { isArrow } from '../../lib/nav/keys.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { effectiveValue } from '../../lib/value.ts';
  import { openShow, playEpisode } from '../actions.ts';
  import Comments from '../parts/Comments.svelte';
  import Icon from '../parts/Icon.svelte';
  import Frame from './Frame.svelte';
  import { holdWhileShown } from '../nostr-hold.svelte.ts';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'episode' }> } = $props();
  // Opened from a card in Home's rows from Nostr: open only while that card could be shown.
  holdWhileShown(() => dialog, () => dialog.nostr);
  const { episode, show } = untrack(() => dialog);
  const value = (QR_BOOSTS || WALLET) ? effectiveValue(show?.value, episode.value) : undefined;
  const lib = app.library;

  let notes: HTMLElement;
  let moreAbove = $state(false);
  let moreBelow = $state(false);
  function edges() {
    moreAbove = notes.scrollTop > 2;
    moreBelow = notes.scrollTop + notes.clientHeight < notes.scrollHeight - 2;
  }
  $effect(() => {
    edges();
    const ro = new ResizeObserver(edges);
    ro.observe(notes);
    return () => ro.disconnect();
  });

  /** Up/Down scroll the notes until they reach an end, then move focus as usual. */
  function scrollNotes(e: KeyboardEvent) {
    if (!isArrow(e)) return;
    const step = notes.clientHeight * 0.6;
    if (e.key === 'ArrowDown' && moreBelow) { e.preventDefault(); notes.scrollBy({ top: step, behavior: 'smooth' }); }
    else if (e.key === 'ArrowUp' && moreAbove) { e.preventDefault(); notes.scrollBy({ top: -step, behavior: 'smooth' }); }
  }
</script>

<Frame title={episode.title} wide>
  <p class="muted small">{[show?.title, formatDate(episode.pubDate), formatDuration(episode.duration), episode.chaptersUrl && 'Chapters', episode.transcripts.length && 'Transcript', value && '⚡ Value for value'].filter(Boolean).join(' · ')}</p>
  <div class="row">
    <button class="btn primary" data-focusable data-autofocus={dialog.focus === 'comments' ? undefined : ''} onclick={() => playEpisode(episode, show)}><Icon name="play" />Play</button>
    <button class="btn" data-focusable onclick={() => { lib.addToQueue(episode, 'next'); app.toast('Playing next', 'ok'); }}><Icon name="queue" />Play next</button>
    <button class="btn" data-focusable onclick={() => { lib.addToQueue(episode); app.toast('Added to Up next', 'ok'); }}><Icon name="plus" />Add to end</button>
    <!-- Whenever a way to tip is on: Boost's own read of the feed decides (saved payment details are only a hint above). -->
    {#if QR_BOOSTS || WALLET}<button class="btn" data-focusable data-key="episode-boost" onclick={() => app.router.openDialog({ kind: 'boost', episode, show })}><Icon name="bolt" />Boost</button>{/if}
    <button class="btn" data-focusable onclick={() => app.router.openDialog({ kind: 'share', episode, show, pairing: app.pairing })}><Icon name="share" />Share</button>
    {#if show && app.router.current.screen.name !== 'show'}<button class="btn" data-focusable onclick={() => openShow(show.feedUrl, show.title, show.image)}>Go to show</button>{/if}
  </div>
  <!-- Long show notes scroll with the remote: the text block itself takes focus, then Up/Down scroll it. -->
  <div class="notes-wrap">
    <!-- A scrollable text region must be focusable to scroll with the remote (WCAG 2.1.1). -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div class="notes" bind:this={notes} data-focusable tabindex="0" role="document" aria-label="Show notes" onkeydown={scrollNotes} onscroll={edges}>{episode.description || 'No show notes.'}</div>
    <span class="fade top" class:on={moreAbove} aria-hidden="true"></span>
    <span class="fade bottom" class:on={moreBelow} aria-hidden="true"></span>
    {#if moreBelow || moreAbove}<span class="hint small" aria-hidden="true">{moreBelow ? '▼' : '▲'} Scroll</span>{/if}
  </div>
  <!-- The newest three; opened to read them (All comments on Now playing), all of them. -->
  <Comments {episode} {show} focus={dialog.focus === 'comments'} limit={dialog.focus === 'comments' ? undefined : 3} />
</Frame>

<style>
  .notes-wrap { position: relative; }
  .notes { white-space: pre-line; max-height: 44vh; overflow: auto; padding: 1.4rem 1.8rem; border-radius: var(--radius); background: var(--bg); color: var(--muted); font-size: 1.5rem; line-height: 1.45; scrollbar-width: none; overflow-wrap: anywhere; }
  .notes:focus { color: var(--fg); }
  /* Fade out the edge where there is more to read, instead of cutting a line in half. */
  .fade { position: absolute; left: 0; right: 0; pointer-events: none; opacity: 0; transition: opacity 150ms ease; }
  .fade.on { opacity: 1; }
  .fade.top { top: 0; height: 4.5rem; border-radius: var(--radius) var(--radius) 0 0; background: linear-gradient(var(--bg), transparent); }
  .fade.bottom { bottom: 0; height: 7rem; border-radius: 0 0 var(--radius) var(--radius); background: linear-gradient(transparent, var(--bg) 85%); }
  .hint { position: absolute; right: 1.6rem; bottom: 0.8rem; padding: 0.1rem 0.9rem; border-radius: 999px; background: var(--surface-2); color: var(--muted); pointer-events: none; }
  .notes:focus ~ .hint { color: var(--fg); }
</style>
