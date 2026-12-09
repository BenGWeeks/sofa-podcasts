<script lang="ts">
  import { untrack } from 'svelte';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import Keyboard from '../parts/Keyboard.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'keyboard' }> } = $props();
  let value = $state(untrack(() => dialog.value ?? ''));
</script>

<Frame title={dialog.title} wide>
  {#if dialog.hint}<p class="muted small">{dialog.hint}</p>{/if}
  <Keyboard bind:value submitLabel={dialog.submitLabel ?? 'Done'} secret={dialog.secret} onsubmit={(v) => dialog.onSubmit(v)} keyPrefix="dlg" />
</Frame>
