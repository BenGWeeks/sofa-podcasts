<script lang="ts">
  /**
   * "Show Nostr comments for this show", on the page of a show added by its address (typed, or
   * from an OPML file). Off until turned on: such a feed may be private, with the listener's own
   * code in its episode ids. Shows from a public directory don't need it.
   */
  import { app } from '../../lib/app.svelte.ts';
  import type { Show } from '../../lib/types.ts';
  import { comments } from '../comments.ts';
  import Icon from './Icon.svelte';

  let { show }: { show: Show } = $props();
  const on = $derived(comments.allowed[show.key] === true);

  function toggle() {
    if (on) {
      if (comments.setShowAllowed(show.key, false)) app.toast('Nostr comments off for this show');
      else app.toast('Couldn’t save that setting', 'error');
      return;
    }
    app.router.openDialog({
      kind: 'confirm',
      title: 'Show Nostr comments for this show?',
      body: 'This show was added by its address, not found in a directory. If it is a private or paid feed, its episode ids can be personal, and looking for comments sends them to public relays. Turn this on only for a public show.',
      confirmLabel: 'Show comments',
      onConfirm: () => {
        // Not saved (storage full or refused): it stays off, and says so.
        if (comments.setShowAllowed(show.key, true)) app.toast('Nostr comments on for this show', 'ok');
        else app.toast('Couldn’t save that setting', 'error');
      },
    });
  }
</script>

{#if comments.enabled && !comments.isListed(show.key)}
  <div class="row">
    <button class="btn" class:on data-focusable data-key="show-comments" aria-pressed={on} onclick={toggle}><Icon name="comments" />Show Nostr comments for this show: {on ? 'On' : 'Off'}</button>
  </div>
{/if}
