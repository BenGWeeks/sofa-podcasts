<script lang="ts">
  /**
   * Voice search. Sofa shows its own "Listening…" bar, records and recognises the speech; this
   * only waits for the words. Closing it (Back, or Cancel) hangs up, which stops Sofa.
   */
  import { onMount, untrack } from 'svelte';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import Icon from '../parts/Icon.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'listen' }> } = $props();
  const { onText } = untrack(() => dialog);

  onMount(() => {
    const stop = new AbortController();
    let open = true;
    api.dictate(stop.signal).then(
      (reply) => {
        if (!open) return;
        app.router.closeDialog();
        if (reply.ok) onText(reply.text);
        // Most answers are just "not now", said calmly; only a missing voice search is a fault.
        else if (reply.message) app.toast(reply.message, reply.error === 'invalid' || reply.error === 'unavailable' ? 'error' : 'info');
      },
      () => {
        if (!open) return;
        app.router.closeDialog();
        app.toast('Voice search isn’t answering. Use the keyboard instead.', 'error');
      },
    );
    return () => { open = false; stop.abort(); };
  });

  /** The OK that opened this is perhaps still held down: its repeats must not press Cancel. */
  function ignoreHeldOk(e: KeyboardEvent) {
    if (e.repeat && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); }
  }
</script>

<svelte:window onkeydowncapture={ignoreHeldOk} />

<Frame title="Listening…">
  <div class="say"><span class="dot"><Icon name="mic" /></span><p class="muted">Say a show, a person or a topic.</p></div>
  <div class="row"><button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Cancel</button></div>
</Frame>

<style>
  .say { display: flex; gap: 2rem; align-items: center; }
  .dot { width: 6.6rem; height: 6.6rem; flex: none; display: grid; place-items: center; border-radius: 50%; background: var(--surface-3); color: var(--fg); animation: pulse 1.4s ease-in-out infinite; }
  .dot :global(.icon) { width: 3.4rem; height: 3.4rem; }
  @keyframes pulse { 50% { opacity: 0.45; } }
</style>
