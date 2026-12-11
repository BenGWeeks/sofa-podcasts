<script lang="ts">
  /**
   * A note from Home's rows from Nostr about an episode no one could name: who wrote it, when, and
   * what they wrote, as plain text (never a title made up from it). If the library has the show,
   * OK on "Open the show" opens it, and the episode in it if its feed has it.
   */
  import { ago } from '../../lib/ago.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { openNostrShow } from '../actions.ts';
  import { nostrHome } from '../nostr-home.ts';
  import Avatar from '../parts/Avatar.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'nostr-note' }> } = $props();
  const e = $derived(dialog.episode);
  const note = $derived(e.note);
  // Checked while open, as the rows are as they are shown: comments switched off (here or in
  // another window), the publisher's no for its show, or (from the friends row) another account
  // or none: it closes, and its words go with it.
  const allowed = $derived(nostrHome.stillShown(dialog.episode, dialog.account));
  let closing = false;
  $effect(() => { if (!allowed && !closing) { closing = true; app.router.closeDialog(); } });
</script>

<Frame title="On Nostr">
  {#if note && allowed}
    <p class="who"><Avatar picture={note.who.author.picture} name={note.who.author.name} size="3.6rem" /><span class="name"><bdi>{note.who.author.name}</bdi></span><span class="muted small">{ago(note.at)}</span></p>
    <p class="text" data-note-text><bdi>{note.text}</bdi></p>
  {/if}
  <p class="muted small">
    {#if e.showTitle}About an episode of <bdi>{e.showTitle}</bdi>{:else}About a podcast episode this TV can’t name{/if}{e.count > 1 ? ` (${e.count} notes about it)` : ''}.
  </p>
  <div class="row">
    {#if e.feedUrl}<button class="btn primary" data-focusable data-autofocus data-key="note-open-show" onclick={() => app.router.closeDialog(() => void openNostrShow(e))}>Open the show</button>{/if}
    <button class="btn" data-focusable data-autofocus={e.feedUrl ? undefined : ''} onclick={() => app.router.closeDialog()}>Close</button>
  </div>
</Frame>

<style>
  .who { display: flex; align-items: center; gap: 1rem; margin: 0; min-width: 0; }
  .name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 1.8rem; line-height: 1.4; }
</style>
