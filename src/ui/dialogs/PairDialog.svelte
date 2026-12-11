<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { accountName } from '../../lib/nostr/account.ts';
  import { TooManyAccounts } from '../../lib/nostr/client.ts';
  import { approvalPage, connectBunker, pairingAsks, startPairing, type Pairing, type SavedSession, type Signer } from '../../lib/nostr/signer.ts';
  import Approval from '../parts/Approval.svelte';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'pair' }> } = $props();
  let pairing = $state<Pairing | null>(null);
  const SCAN = 'Scan this with your signer app (for example Amber), then approve the connection on your phone.';
  let status = $state(SCAN);
  let failed = $state(false);
  /**
   * The signer's approval page (nsec.app and the like), shown as a QR code to open on the phone:
   * the QR code attempt's here, a pasted bunker's on its keyboard (the dialog on top). Each is
   * cleared when its attempt ends.
   */
  let approval = $state('');
  let typedApproval = $state('');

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
      // Pair again: the same account back keeps what was its; another account is added (if there is room).
      const back = dialog.again === saved.userPubkey;
      // Said by name: an account paired already (Add account, answered by one) is only signed in as.
      const known = app.nostrAccounts.find((a) => a.pubkey === saved.userPubkey);
      const name = accountName(saved.userPubkey, known?.profile);
      app.adoptPairing(signer, saved);
      app.toast(back ? 'Paired again' : known ? `Already paired: signed in as ${name}` : `Signed in as ${name}`, 'ok');
      await tick();
    } catch (e) {
      void signer.close?.().catch(() => undefined);
      if (!(e instanceof TooManyAccounts)) throw e;
      app.toast(e.message, 'error');
      // Refused (four paired already): nothing changed, so nowhere new to go. This dialog closes,
      // with the bunker keyboard over it if that is how it was answered, as the QR code's does.
      const index = app.router.dialogs.findIndex((d) => d.dialog === dialog);
      if (index >= 0) app.router.closeDialogsFrom(index); else app.router.closeDialog();
      return;
    } finally {
      app.acting = null;
    }
    if (app.router.dialogs.length > 1) app.router.openTab({ name: 'settings' }); else app.router.closeDialog();
  }
  // Back (or leaving in any other way) gives up at once: the phone may answer later, for nothing.
  function cancel() { typed?.abort(); pairing?.cancel(); }

  function begin() {
    failed = false;
    status = SCAN;
    approval = '';
    const mine: Pairing = pairing = startPairing({
      relays: app.config.nostrRelays, appName: 'Sofa Podcasts',
      onAuth: (url) => { const page = approvalPage(url); if (page && !gone && pairing === mine) approval = page; },
    });
    mine.session.then((done) => paired(done, 'qr'), () => {
      if (pairing === mine) approval = '';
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
      approval: () => typedApproval,
      onSubmit: async (value, keyboardGone) => {
        typed?.abort(); // pressed twice: the last one counts
        const mine = typed = new AbortController();
        typedApproval = '';
        // Given up the moment the keyboard goes, however it goes.
        if (keyboardGone.aborted) mine.abort(); else keyboardGone.addEventListener('abort', () => mine.abort(), { once: true });
        const onAuth = (url: string) => { const page = approvalPage(url); if (page && typed === mine && !mine.signal.aborted) typedApproval = page; };
        try {
          const done = await connectBunker(value, mine.signal, onAuth);
          if (mine.signal.aborted) { void done.signer.close?.().catch(() => undefined); return; }
          await paired(done, 'typed');
        } catch (e) {
          if (!mine.signal.aborted) app.toast((e as Error).message, 'error');
        } finally {
          if (typed === mine) typedApproval = ''; // this attempt is over, however it ended
        }
      },
    });
  }
</script>

<Frame title={dialog.again ? `Pair ${accountName(dialog.again, app.nostrAccounts.find((a) => a.pubkey === dialog.again)?.profile)} again` : dialog.add ? 'Add an account' : 'Pair your Nostr signer'} wide>
  <div class="pair">
    {#if approval}<Approval url={approval} />{:else if pairing}<QrCode text={pairing.uri} />{/if}
    <div class="side">
      {#if !approval}<p class:muted={!failed}>{status}</p>{/if}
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
