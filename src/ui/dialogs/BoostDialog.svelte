<script lang="ts">
  /**
   * A boost. By default it is paid by QR code: the server asks the show's Lightning address for
   * an invoice, the TV shows it, and the phone's wallet pays it (approved there). The code is
   * hidden when it expires, on Back and on Home. With a wallet added and switched on, "Pay from
   * wallet" reviews exactly who gets what; that review's Send is the only thing that pays, through
   * the single-use confirmation the server handed out for it.
   */
  import { onMount, untrack } from 'svelte';
  import { payApi } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import type { PaymentResult, PreparedPayment, QrInvoice } from '../../../shared/payments.ts';
  import { effectiveValue, qrRecipient } from '../../lib/value.ts';
  import { sats } from '../actions.ts';
  import Icon from '../parts/Icon.svelte';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'boost' }> } = $props();
  // A dialog is made for one episode and never re-targeted.
  const { episode, show } = untrack(() => dialog);
  const value = effectiveValue(show?.value, episode.value);
  const recipient = qrRecipient(value);
  const AMOUNTS = [100, 500, 1000, 2100, 5000, 10000];

  let amount = $state(1000);
  let message = $state('');
  let alsoNostr = $state(false);
  let step = $state<'choose' | 'qr' | 'paid' | 'review' | 'sending' | 'done'>('choose');
  let invoice = $state<QrInvoice | null>(null);
  let now = $state(Date.now());
  let busy = $state(false);
  let prepared = $state<PreparedPayment | null>(null);
  let result = $state<PaymentResult | null>(null);
  let error = $state('');
  let noteStatus = $state('');
  let gone = false;

  const wallet = $derived(app.wallet.configured && app.wallet.enabled);
  const left = $derived(invoice ? Math.max(0, Math.ceil((invoice.expiresAt - now) / 1000)) : 0);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  function editMessage() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Boost message', value: message, submitLabel: 'Done', hint: 'Optional. The podcaster sees it with your boost, if their wallet takes messages.',
      onSubmit: (v) => { message = v.slice(0, 500); app.router.closeDialog(); },
    });
  }

  /** The invoice for the phone to pay. */
  async function showCode() {
    error = '';
    busy = true;
    try {
      const got = await payApi.qrInvoice({ sats: amount, message, value });
      if (gone) return;
      invoice = got;
      now = Date.now();
      step = 'qr';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; }
  }

  /** Expired, Back or Home: the code is not shown again. */
  function hideCode(next: typeof step = 'choose') {
    invoice = null;
    if (step === 'qr') step = next;
  }

  async function review() {
    error = '';
    busy = true;
    try {
      prepared = await app.prepareBoost({ sats: amount, message, value: value!, meta: app.meta(episode, show) });
      if (gone) { void payApi.cancelBoost(prepared.confirmId).catch(() => undefined); return; }
      step = 'review';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; }
  }

  function backToChoose() {
    if (prepared) void payApi.cancelBoost(prepared.confirmId).catch(() => undefined);
    prepared = null;
    step = 'choose';
  }

  async function send() {
    if (!prepared) return;
    step = 'sending';
    try {
      result = await app.confirmBoost(prepared.confirmId);
      step = 'done';
      if (alsoNostr && result.paidSats > 0) {
        noteStatus = 'Posting to Nostr (sign on your phone)…';
        app.nostr.publish(app.boostTemplate(episode, show, result.paidSats, message))
          .then(() => { noteStatus = 'Posted to Nostr.'; })
          .catch((e) => { noteStatus = `Not posted to Nostr: ${(e as Error).message}`; });
      }
    } catch (e) {
      error = (e as Error).message;
      prepared = null;
      step = 'choose';
    }
  }

  function leave() {
    if (gone) return;
    gone = true;
    hideCode();
    if (prepared && step === 'review') void payApi.cancelBoost(prepared.confirmId).catch(() => undefined);
  }

  function close() {
    leave();
    app.router.closeDialog();
  }

  function addWallet() {
    leave();
    app.router.closeDialog(() => { app.router.openTab({ name: 'settings' }); app.router.openDialog({ kind: 'add-wallet' }); });
  }

  onMount(() => {
    app.router.whenLeaving(leave);
    // Home on the remote hides the app: the code goes with it.
    const hidden = () => { if (document.visibilityState === 'hidden' && !gone) close(); };
    document.addEventListener('visibilitychange', hidden);
    let asking = false;
    const timer = setInterval(async () => {
      now = Date.now();
      if (!invoice) return;
      if (left <= 0) { hideCode(); error = 'That code expired, so nothing can be paid with it. Make a new one if you like.'; return; }
      // The recipient can say when it is paid (LUD-21): ask every few seconds.
      if (!invoice.verifiable || asking || Math.floor(now / 1000) % 3) return;
      asking = true;
      const id = invoice.id;
      try { if ((await payApi.qrPaid(id)).paid && invoice?.id === id) hideCode('paid'); } catch { /* ask again */ } finally { asking = false; }
    }, 1000);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hidden); leave(); };
  });
</script>

<Frame title="Boost “{episode.title}”" wide>
  {#if !value}
    <p class="muted">This episode does not take Lightning payments.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if !recipient && !wallet}
    <p>This show needs a connected wallet.</p>
    <p class="muted small">Its recipients can only be paid by keysend, which a QR code can't do. Add a wallet in Settings to boost it.</p>
    <div class="row">
      <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
      <button class="btn primary" data-focusable data-key="boost-add-wallet" onclick={addWallet}>{app.wallet.configured ? 'Open Settings' : 'Add wallet'}</button>
    </div>
  {:else if step === 'choose'}
    <p class="muted">
      {#if recipient}Boost to <b>{recipient.name || recipient.address}</b>, paid with your phone’s wallet.{:else}Paid from your wallet.{/if}
      {#if wallet}From the wallet, it is split between {value.recipients.length} recipient{value.recipients.length === 1 ? '' : 's'} as the show asks.{/if}
    </p>
    <div class="row amounts">
      {#each AMOUNTS as a (a)}
        <button class="btn amount" class:on={amount === a} data-focusable data-autofocus={a === amount ? '' : undefined} onclick={() => (amount = a)}>{a.toLocaleString('en')}</button>
      {/each}
    </div>
    <div class="row">
      <button class="btn" data-focusable onclick={editMessage}><Icon name="transcript" />{message ? `“${message.slice(0, 40)}${message.length > 40 ? '…' : ''}”` : 'Add a message'}</button>
      {#if wallet && app.nostrPaired && app.nostrApproved}
        <button class="btn" class:on={alsoNostr} data-focusable onclick={() => (alsoNostr = !alsoNostr)}>Also post on Nostr: {alsoNostr ? 'Yes' : 'No'}</button>
      {/if}
    </div>
    {#if error}<p class="err">{error}</p>{/if}
    <div class="row">
      <button class="btn" data-focusable onclick={close}>Cancel</button>
      {#if recipient}<button class="btn primary" data-focusable data-key="boost-qr" disabled={busy} onclick={showCode}><Icon name="bolt" />Show QR code for {sats(amount)}</button>{/if}
      {#if wallet}<button class="btn" class:primary={!recipient} data-focusable data-key="boost-wallet" disabled={busy} onclick={review}>Pay {sats(amount)} from wallet</button>{/if}
    </div>
  {:else if step === 'qr' && invoice}
    <div class="pay">
      <QrCode text={`lightning:${invoice.invoice}`.toUpperCase()} />
      <div class="side">
        <p>Boost to <b>{invoice.recipient}</b>: <b class="amt">{sats(invoice.sats)}</b></p>
        <p class="muted">Scan it with your phone’s wallet and approve it there.</p>
        <p class="muted small">{invoice.verifiable ? 'This screen will say when it is paid.' : 'Paid on your phone? Thanks!'} The code goes in {clock(left)}.</p>
        <button class="btn" data-focusable data-autofocus data-key="boost-qr-done" onclick={close}>{invoice.verifiable ? 'Cancel' : 'Done'}</button>
      </div>
    </div>
  {:else if step === 'paid'}
    <p>Paid. Thank you for supporting the show.</p>
    <button class="btn primary" data-focusable data-autofocus onclick={close}>Done</button>
  {:else if step === 'review' && prepared}
    <p>Send <b class="amt">{sats(prepared.totalSats)}</b> to {show?.title ?? 'this show'}?</p>
    <ul class="splits">
      {#each prepared.splits as s, i (i)}<li><span>{s.name}</span><span>{sats(s.sats)}</span></li>{/each}
    </ul>
    {#if message}<p class="muted">Message: “{message}”</p>{/if}
    <p class="muted small">Left in the daily budget after this: {sats(prepared.budgetLeftSats - prepared.totalSats)}. Lightning payments can't be undone.</p>
    <div class="row">
      <!-- Back has focus first: OK alone never sends money. -->
      <button class="btn" data-focusable data-autofocus onclick={backToChoose}>Back</button>
      <button class="btn primary danger" data-focusable onclick={send}><Icon name="bolt" />Send {sats(prepared.totalSats)}</button>
    </div>
  {:else if step === 'sending'}
    <p class="muted">Sending through your wallet…</p>
  {:else if result}
    <p>{result.paidSats ? `Sent ${sats(result.paidSats)}. Thank you for supporting the show.` : 'Nothing was sent.'}</p>
    <ul class="splits">
      {#each result.outcomes as o, i (i)}<li class:bad={!o.ok}><span>{o.name}</span><span>{o.ok ? sats(o.sats) : o.error}</span></li>{/each}
    </ul>
    {#if noteStatus}<p class="muted small">{noteStatus}</p>{/if}
    <button class="btn primary" data-focusable data-autofocus onclick={close}>Done</button>
  {/if}
</Frame>

<style>
  .amounts { gap: 1rem; }
  .amount { min-width: 9rem; justify-content: center; font-variant-numeric: tabular-nums; }
  .amt { font-size: 2.4rem; }
  .pay { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .side { display: grid; gap: 1.4rem; justify-items: start; }
  .splits { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
  .splits li { display: flex; justify-content: space-between; gap: 2rem; padding: 0.8rem 1.4rem; border-radius: 0.8rem; background: var(--bg); }
  .bad { color: var(--danger); }
  .err { color: var(--danger); }
</style>
