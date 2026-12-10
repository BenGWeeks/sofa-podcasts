<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import Approval from '../parts/Approval.svelte';
  import Keyboard from '../parts/Keyboard.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'keyboard' }> } = $props();
  let value = $state(untrack(() => dialog.value ?? ''));
  // Aborted when this keyboard goes, by any route (Back, the browser's own Back, closed from
  // elsewhere): what was submitted from it gives up.
  const closed = new AbortController();
  app.router.whenLeaving(() => closed.abort());
  onDestroy(() => closed.abort());
</script>

<Frame title={dialog.title} wide>
  {#if dialog.approval?.()}<Approval url={dialog.approval()} size="20rem" />{/if}
  {#if dialog.hint}<p class="muted small">{dialog.hint}</p>{/if}
  <Keyboard bind:value submitLabel={dialog.submitLabel ?? 'Done'} secret={dialog.secret} onsubmit={(v) => dialog.onSubmit(v, closed.signal)} keyPrefix="dlg" />
</Frame>
