<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import { connectBunker, startPairing, type Pairing } from '../../lib/nostr/signer.ts';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let pairing = $state<Pairing | null>(null);
  let status = $state('Scan this with your signer app (for example Amber), then approve the connection on your phone.');
  let failed = $state(false);

  function begin() {
    failed = false;
    pairing = startPairing({ relays: app.config.nostrRelays, appName: 'Sofa Podcasts' });
    pairing.session.then(({ signer, saved }) => {
      app.nostr.adopt(signer, saved);
      app.nostrChanged();
      app.toast('Signer paired', 'ok');
      app.router.closeDialog();
    }).catch(() => {
      failed = true;
      status = 'No answer from a signer. Try again, or use a bunker:// string.';
    });
  }
  onMount(() => {
    begin();
    return () => pairing?.cancel();
  });

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Paste a bunker:// string', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never paste your nsec (private key) anywhere.',
      onSubmit: async (value) => {
        try {
          const { signer, saved } = await connectBunker(value);
          pairing?.cancel();
          app.nostr.adopt(signer, saved);
          app.nostrChanged();
          app.toast('Signer paired', 'ok');
          app.router.openTab({ name: 'settings' });
        } catch (e) {
          app.toast((e as Error).message, 'error');
        }
      },
    });
  }
</script>

<Frame title="Pair your Nostr signer" wide>
  <div class="pair">
    {#if pairing}<QrCode text={pairing.uri} />{/if}
    <div class="side">
      <p class:muted={!failed}>{status}</p>
      <p class="muted small">Sofa Podcasts asks only to sign notes and “now listening” statuses. Your private key never leaves your phone.</p>
      <div class="row">
        <button class="btn" data-focusable data-autofocus onclick={() => app.router.closeDialog()}>Cancel</button>
        {#if failed}<button class="btn" data-focusable onclick={begin}>Try again</button>{/if}
        <button class="btn" data-focusable onclick={useBunker}>Use bunker://</button>
      </div>
    </div>
  </div>
</Frame>

<style>
  .pair { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .side { display: grid; gap: 1.6rem; }
</style>
