<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { approvalPage, connectBunker, pairingAsks, startPairing, type Pairing, type SavedSession, type Signer } from '../../lib/nostr/signer.ts';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'pair' }> } = $props();
  let pairing = $state<Pairing | null>(null);
  let status = $state('Scan this with your signer app (for example Amber), then approve the connection on your phone.');
  let failed = $state(false);
  /** The signer's approval page (nsec.app and the like), shown as a QR code to open on the phone. */
  let approval = $state('');
  const onAuth = (url: string) => { const page = approvalPage(url); if (page && !gone) approval = page; };

  /** The bunker:// string being connected to. */
  let typed: AbortController | null = null;

  /**
   * Once, for whichever answers first: the other attempt is given up (never this one: its signer
   * is the new pairing). Started for one account (or none): if that has changed meanwhile, here or
   * in another window, the result is dropped and its signer closed (App closes the dialog, and
   * says so).
   */
  async function paired({ signer, saved }: { signer: Signer; saved: SavedSession }, from: 'qr' | 'typed') {
    if (from === 'qr') typed?.abort(); else pairing?.cancel();
    if (gone || !app.stillSignedIn(dialog.pairing)) { void signer.close?.().catch(() => undefined); return; }
    app.acting = dialog; // this change is ours: closed here, once
    try {
      app.nostr.adopt(signer, saved);
      app.nostrChanged();
      app.toast('Signer paired', 'ok');
      await tick();
    } finally {
      app.acting = null;
    }
    if (app.router.dialogs.length > 1) app.router.openTab({ name: 'settings' }); else app.router.closeDialog();
  }
  // Back (or leaving in any other way) gives up at once: the phone may answer later, for nothing.
  function cancel() { typed?.abort(); pairing?.cancel(); }

  function begin() {
    failed = false;
    approval = '';
    const mine = pairing = startPairing({ relays: app.config.nostrRelays, appName: 'Sofa Podcasts', onAuth });
    mine.session.then((done) => paired(done, 'qr'), () => {
      if (gone || pairing !== mine) return;
      failed = true;
      status = 'No answer from a signer. Try again, or use a bunker:// string.';
    });
  }
  let gone = false;
  onMount(() => {
    begin();
    const leave = () => { gone = true; cancel(); };
    app.router.whenLeaving(leave);
    return leave;
  });

  function useBunker() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Paste a bunker:// string', submitLabel: 'Connect', secret: true,
      hint: 'From your signer app: “bunker://…”. Never paste your nsec (private key) anywhere.',
      onSubmit: async (value, keyboardGone) => {
        typed?.abort(); // pressed twice: the last one counts
        const mine = typed = new AbortController();
        // Given up the moment the keyboard goes, however it goes.
        if (keyboardGone.aborted) mine.abort(); else keyboardGone.addEventListener('abort', () => mine.abort(), { once: true });
        try {
          const done = await connectBunker(value, mine.signal, onAuth);
          if (mine.signal.aborted) { void done.signer.close?.().catch(() => undefined); return; }
          await paired(done, 'typed');
        } catch (e) {
          if (!mine.signal.aborted) app.toast((e as Error).message, 'error');
        }
      },
    });
  }
</script>

<Frame title="Pair your Nostr signer" wide>
  <div class="pair">
    {#if approval}<QrCode text={approval} />{:else if pairing}<QrCode text={pairing.uri} />{/if}
    <div class="side">
      {#if approval}
        <p data-key="pair-approve"><strong>Approve on your phone</strong></p>
        <p class="muted">Your signer asks you to approve Sofa Podcasts on its page: scan this code to open it, then approve.</p>
        <p class="muted small"><bdi>{new URL(approval).host}</bdi></p>
      {:else}
        <p class:muted={!failed}>{status}</p>
      {/if}
      <p class="muted small">{pairingAsks()}</p>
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
