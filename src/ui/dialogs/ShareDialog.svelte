<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { NostrCancelled } from '../../lib/nostr/index.ts';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'share' }> } = $props();
  // Written once, when the dialog opens: the note shows the time you pressed Share.
  const template = untrack(() => app.shareTemplate(dialog.episode, dialog.show));
  let phase = $state<'ready' | 'signing' | 'sending' | 'done' | 'error' | 'cancelled'>('ready');
  let message = $state('');
  // Back while waiting for the signer gives up, the moment it is pressed: nothing is posted, even
  // if the phone signs later. Once it is on its way to the relays it can't be called back.
  const closed = new AbortController();
  const settled = app.router.whenLeaving(() => closed.abort());
  onDestroy(() => { closed.abort(); settled(); });
  /** Everything in the post that the text above it does not show. */
  const ids = template.tags.filter(([name]) => name === 'i').map(([, id]) => id!.replace(/^podcast:item:guid:/, 'episode ').replace(/^podcast:guid:/, 'show '));

  async function post() {
    phase = 'signing';
    try {
      if (!app.nostr.approved) { app.nostr.approve(); app.nostrChanged(); }
      const { result } = await app.nostr.publish(template, { signal: closed.signal, onSending: () => { phase = 'sending'; } });
      message = `Posted to ${result.ok.length} relay${result.ok.length === 1 ? '' : 's'}.`;
      phase = 'done';
    } catch (e) {
      message = (e as Error).message;
      phase = e instanceof NostrCancelled ? 'cancelled' : 'error';
    }
    // The dialog has gone: say how it ended all the same.
    if (closed.signal.aborted) app.toast(message, phase === 'done' ? 'ok' : phase === 'error' ? 'error' : 'info');
  }
</script>

<Frame title="Share on Nostr">
  {#if !app.nostrPaired}
    <p class="muted">Pair your signer app first, in Settings → Nostr. Your key stays on your phone.</p>
    <div class="row">
      <button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Close</button>
      <button class="btn primary" data-focusable onclick={() => app.router.openTab({ name: 'settings' })}>Open Settings</button>
    </div>
  {:else}
    <pre class="note">{template.content}</pre>
    {#if ids.length}<p class="muted small ids">Also in the post, so apps can tell which episode it is: {ids.join(', ')}</p>{/if}
    {#if phase === 'ready'}
      {#if !app.nostrApproved}
        <p class="warn">This is the first post from Sofa Podcasts. Nostr posts are public and permanent. Posting also allows future posts you choose (each one is still signed on your phone).</p>
      {:else}
        <p class="muted small">Public and permanent. Your signer app will ask you to sign it.</p>
      {/if}
      <div class="row">
        <button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Cancel</button>
        <button class="btn primary" data-focusable onclick={post}>{app.nostrApproved ? 'Post' : 'Allow and post'}</button>
      </div>
    {:else if phase === 'signing'}
      <p class="muted">Waiting for your signer app to sign… Press Back to give up.</p>
    {:else if phase === 'sending'}
      <p class="muted">Signed. Sending it to the relays…</p>
    {:else}
      <p class:warn={phase === 'error'}>{message}</p>
      <button class="btn primary" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Done</button>
    {/if}
  {/if}
</Frame>

<style>
  .note { white-space: pre-wrap; font-family: var(--sans); font-size: 1.6rem; padding: 1.4rem 1.8rem; margin: 0; border-radius: var(--radius); background: var(--bg); }
  .ids { overflow-wrap: anywhere; }
  .warn { color: var(--danger); }
</style>
