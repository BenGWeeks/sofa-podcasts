<script lang="ts">
  /**
   * Add a wallet from a phone, as Sofa's Lightning Piggy does: the QR code opens a one-time page
   * on this PC (home network only) where the phone pastes its Nostr Wallet Connect string. The
   * string goes straight to the server; this page never sees it. Leaving the dialog (Back, or
   * Home on the remote) closes the phone's page at once; so does this screen going away without a
   * word (it renews the page every second, and the server closes it after a few seconds without).
   */
  import { onMount } from 'svelte';
  import { walletApi } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { WalletStatus } from '../../../shared/payments.ts';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let url = $state('');
  /** The session this screen shows: it renews and closes only that one. */
  let session = '';
  /** The server says this code's page has gone (its lease ran out, or it was closed). */
  let ended = $state(false);
  /** When the server last said this code's page is open (performance.now()). */
  let renewedAt = 0;
  /** The server closes the page this long after the last renewal: no renewal for that long, and the code is hidden. */
  const LEASE_MS = 5000;
  /** After the code has gone: what the server says happened (asked, not assumed). */
  let outcome = $state<'checking' | 'none' | 'unknown'>('checking');
  let concluding = false;
  let expiresAt = $state(0);
  let now = $state(Date.now());
  let problem = $state('');
  let starting = $state(true);
  let gone = false;
  const left = $derived(Math.max(0, Math.ceil((expiresAt - now) / 1000)));
  const expired = $derived(!!url && (left === 0 || ended));

  async function begin() {
    starting = true;
    problem = '';
    url = '';
    ended = false;
    outcome = 'checking';
    concluding = false;
    try {
      const reply = await walletApi.openPairing();
      if (gone) { if (reply.ok) void walletApi.closePairing(reply.session).catch(() => undefined); return; }
      if (reply.ok) { url = reply.url; expiresAt = reply.expiresAt; session = reply.session; renewedAt = performance.now(); } else problem = reply.message;
    } catch (e) {
      if (!gone) problem = (e as Error).message;
    }
    starting = false;
  }

  /** Close the phone's page (and hide its code) at once. */
  function stop() {
    if (gone) return;
    gone = true;
    url = '';
    if (session) void walletApi.closePairing(session).catch(() => undefined);
  }

  /** The wallet added just in time is a success, not "nothing was added". */
  function added(status: WalletStatus) {
    app.wallet = status;
    stop();
    app.toast(`Wallet added (${status.walletLabel})`, 'ok');
    app.router.closeDialog();
  }

  /**
   * The code has gone (its time, or the page's lease): close that session first, so nothing can
   * be added after the answer, then ask the server what happened. If either can't be confirmed,
   * say so rather than guess.
   */
  async function conclude() {
    if (concluding) return;
    concluding = true;
    // That code is finished from now on, whatever the clocks say next: only New code shows one.
    ended = true;
    outcome = 'checking';
    const closing = session;
    try {
      await walletApi.closePairing(closing);
      if (session === closing) session = ''; // closed: stop() needn't close it again
      const status = await walletApi.wallet();
      if (gone) return;
      if (status.configured) added(status); else outcome = 'none';
    } catch { if (!gone) outcome = 'unknown'; }
  }

  onMount(() => {
    void begin();
    app.router.whenLeaving(stop);
    // Home on the remote hides the app: the code goes too.
    const hidden = () => { if (document.visibilityState === 'hidden') { stop(); app.router.closeDialog(); } };
    document.addEventListener('visibilitychange', hidden);
    const timer = setInterval(async () => {
      now = Date.now();
      if (!url) return;
      if (expired) { void conclude(); return; }
      // No word from the server for as long as it keeps the page (it restarted, say): the page has
      // gone, so the code goes too, and a new one is offered.
      if (performance.now() - renewedAt > LEASE_MS) { ended = true; void conclude(); return; }
      try {
        const asked = session;
        const status = await walletApi.renewPairing(asked);
        if (gone || asked !== session) return;
        // The page has gone without a wallet (its lease ran out after a stall, say): offer a new code now.
        if (!status.configured) { if (status.pairing) renewedAt = performance.now(); else { ended = true; void conclude(); } return; }
        added(status);
      } catch { /* ask again */ }
    }, 1000);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hidden); stop(); };
  });
</script>

<Frame title="Add a wallet" wide>
  <div class="pair">
    {#if url && !expired}<QrCode text={url} />{/if}
    <div class="side">
      {#if starting}
        <p class="muted">Opening a page for your phone…</p>
      {:else if problem}
        <p class="err">{problem}</p>
      {:else if expired}
        <p>That code has {ended && left > 0 ? 'stopped working' : 'expired'}.
          {outcome === 'checking' ? 'Checking whether the wallet was added…' : outcome === 'none' ? 'Nothing was added.' : 'Couldn’t confirm whether the wallet was added.'}</p>
      {:else}
        <p>Scan this with your phone’s camera. On the page it opens, paste a <b>Nostr Wallet Connect</b> string from your wallet app.</p>
        <p class="muted small">Give that connection its own small budget in the wallet. The page works on your home Wi-Fi only, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} more, and closes when you leave this screen.</p>
        <p class="muted small url">{url}</p>
      {/if}
      <div class="row">
        <button class="btn" data-focusable data-autofocus data-key="aw-cancel" onclick={() => app.router.closeDialog()}>Cancel</button>
        {#if !starting && (problem || expired)}<button class="btn primary" data-focusable data-key="aw-again" onclick={begin}>New code</button>{/if}
      </div>
    </div>
  </div>
</Frame>

<style>
  .pair { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .side { display: grid; gap: 1.6rem; }
  .url { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .err { color: var(--danger); }
</style>
