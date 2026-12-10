<script lang="ts">
  import { tick } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'confirm' }> } = $props();
  let busy = $state(false);
  async function confirm() {
    busy = true;
    // Opened for one signed-in account, and it has changed: acts for nobody. App closes it, and says so.
    if (dialog.pairing !== undefined && !app.stillSignedIn(dialog.pairing)) return;
    // What it changes (signing out) is its own doing: it says so and closes itself, not App too.
    if (dialog.pairing !== undefined) app.confirmingFor = dialog.pairing;
    try {
      await dialog.onConfirm();
      await tick(); // App's pairing effect has run, knowing this
    } catch (e) {
      app.toast((e as Error).message, 'error');
    } finally {
      app.confirmingFor = undefined;
    }
    app.router.closeDialog();
  }
</script>

<Frame title={dialog.title}>
  <p class="muted">{dialog.body}</p>
  <div class="row">
    <!-- The safe choice has focus first: OK alone never confirms. -->
    <button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>{dialog.cancelLabel ?? 'Cancel'}</button>
    <button class="btn primary" class:danger={dialog.danger} data-focusable disabled={busy} onclick={confirm}>{dialog.confirmLabel}</button>
  </div>
</Frame>
