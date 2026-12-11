<script lang="ts">
  /**
   * A note from Home's rows from Nostr about an episode no one could name: who wrote it, when, and
   * what they wrote, as plain text (never a title made up from it). If the library has the show,
   * OK on "Open the show" opens it, and the episode in it if its feed has it.
   */
  import { ago } from '../../lib/ago.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { isArrow } from '../../lib/nav/keys.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { openNostrShow } from '../actions.ts';
  import { holdWhileShown } from '../nostr-hold.svelte.ts';
  import Avatar from '../parts/Avatar.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'nostr-note' }> } = $props();
  const e = $derived(dialog.episode);
  const note = $derived(e.note);
  // Checked while open, as the rows are as they are shown: comments switched off (here or in
  // another window), the publisher's no for its show, or (from the friends row) another account
  // or none: it closes, and its words go with it.
  const hold = holdWhileShown(() => dialog, () => dialog);

  // A long note (ten lines of wide characters, say) scrolls with the remote, as an episode's show
  // notes do: the text takes focus, then Up/Down scroll it until an end, then move focus as usual.
  let text = $state<HTMLElement>();
  let moreAbove = $state(false);
  let moreBelow = $state(false);
  function edges() {
    if (!text) return;
    moreAbove = text.scrollTop > 2;
    moreBelow = text.scrollTop + text.clientHeight < text.scrollHeight - 2;
  }
  $effect(() => {
    if (!text) return;
    edges();
    const ro = new ResizeObserver(edges);
    ro.observe(text);
    return () => ro.disconnect();
  });
  function scroll(e: KeyboardEvent) {
    if (!text || !isArrow(e)) return;
    const step = text.clientHeight * 0.6;
    if (e.key === 'ArrowDown' && moreBelow) { e.preventDefault(); text.scrollBy({ top: step, behavior: 'smooth' }); }
    else if (e.key === 'ArrowUp' && moreAbove) { e.preventDefault(); text.scrollBy({ top: -step, behavior: 'smooth' }); }
  }
</script>

<Frame title="On Nostr">
  {#if note && hold.allowed}
    <p class="who"><Avatar picture={note.who.author.picture} name={note.who.author.name} size="3.6rem" /><span class="name"><bdi>{note.who.author.name}</bdi></span><span class="muted small">{ago(note.at)}</span></p>
    <div class="text-wrap">
      <!-- A scrollable text region must be focusable to scroll with the remote (WCAG 2.1.1). -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div class="text" bind:this={text} data-note-text data-focusable tabindex="0" role="document" aria-label="The note" onkeydown={scroll} onscroll={edges}><bdi>{note.text}</bdi></div>
      <span class="fade top" class:on={moreAbove} aria-hidden="true"></span>
      <span class="fade bottom" class:on={moreBelow} aria-hidden="true"></span>
      {#if moreBelow || moreAbove}<span class="hint small" aria-hidden="true">{moreBelow ? '▼' : '▲'} Scroll</span>{/if}
    </div>
  {/if}
  <p class="muted small">
    {#if e.showTitle}About an episode of <bdi>{e.showTitle}</bdi>{:else}About a podcast episode this TV can’t name{/if}{e.count > 1 ? ` (${e.count} comments)` : ''}.
  </p>
  <div class="row">
    {#if e.feedUrl}<button class="btn primary" data-focusable data-autofocus data-key="note-open-show" onclick={() => app.router.closeDialog(() => void openNostrShow(e, dialog.account))}>Open the show</button>{/if}
    <button class="btn" data-focusable data-autofocus={e.feedUrl ? undefined : ''} onclick={() => app.router.closeDialog()}>Close</button>
  </div>
</Frame>

<style>
  .who { display: flex; align-items: center; gap: 1rem; margin: 0; min-width: 0; }
  .name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .text-wrap { position: relative; }
  .text { margin: 0; max-height: 50vh; overflow: auto; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--bg); scrollbar-width: none; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 1.8rem; line-height: 1.4; }
  /* Fade out the edge where there is more to read, instead of cutting a line in half. */
  .fade { position: absolute; left: 0; right: 0; pointer-events: none; opacity: 0; transition: opacity 150ms ease; }
  .fade.on { opacity: 1; }
  .fade.top { top: 0; height: 4.5rem; border-radius: var(--radius) var(--radius) 0 0; background: linear-gradient(var(--bg), transparent); }
  .fade.bottom { bottom: 0; height: 7rem; border-radius: 0 0 var(--radius) var(--radius); background: linear-gradient(transparent, var(--bg) 85%); }
  .hint { position: absolute; right: 1.6rem; bottom: 0.8rem; padding: 0.1rem 0.9rem; border-radius: 999px; background: var(--surface-2); color: var(--muted); pointer-events: none; }
  .text:focus ~ .hint { color: var(--fg); }
</style>
