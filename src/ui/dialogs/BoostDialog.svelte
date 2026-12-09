<script lang="ts">
  /**
   * A boost: choose an amount (and a message), review exactly who gets what, then send. The
   * review step's Send is the only thing that pays, and only through the single-use
   * confirmation the payment service handed out for exactly this review.
   */
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import type { PaymentResult, PreparedPayment } from '../../lib/payments/types.ts';
  import { effectiveValue } from '../../lib/value.ts';
  import { sats } from '../actions.ts';
  import Icon from '../parts/Icon.svelte';
  import Frame from './Frame.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'boost' }> } = $props();
  import { untrack } from 'svelte';
  // A dialog is made for one episode and never re-targeted.
  const { episode, show } = untrack(() => dialog);
  const value = effectiveValue(show?.value, episode.value);
  const AMOUNTS = [100, 500, 1000, 2100, 5000, 10000];

  let amount = $state(1000);
  let message = $state('');
  let alsoNostr = $state(false);
  let step = $state<'choose' | 'review' | 'sending' | 'done'>('choose');
  let prepared = $state<PreparedPayment | null>(null);
  let result = $state<PaymentResult | null>(null);
  let error = $state('');
  let noteStatus = $state('');

  const blocked = $derived(!value ? 'This episode does not take Lightning payments.'
    : !app.wallet.configured ? 'Connect a wallet first, in Settings → Value for value.'
    : !app.wallet.enabled ? 'Payments are off. Switch them on in Settings → Value for value.' : '');

  function editMessage() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Boost message', value: message, submitLabel: 'Done', hint: 'Optional. The podcaster sees it with your boost.',
      onSubmit: (v) => { message = v.slice(0, 500); app.router.closeDialog(); },
    });
  }

  function review() {
    error = '';
    try {
      prepared = app.prepareBoost({ sats: amount, message, value: value!, meta: app.meta(episode, show) });
      step = 'review';
    } catch (e) {
      error = (e as Error).message;
    }
  }

  function backToChoose() {
    if (prepared) app.payments.cancel(prepared.confirmId);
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

  function close() {
    if (prepared && step === 'review') app.payments.cancel(prepared.confirmId);
    app.router.closeDialog();
  }
</script>

<Frame title="Boost “{episode.title}”" wide>
  {#if blocked}
    <p class="muted">{blocked}</p>
    <div class="row">
      <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
      {#if value}<button class="btn primary" data-focusable onclick={() => app.router.tabTo({ name: 'settings' })}>Open Settings</button>{/if}
    </div>
  {:else if step === 'choose'}
    <p class="muted">A one-off thank-you in sats, split between {value!.recipients.length} recipient{value!.recipients.length === 1 ? '' : 's'} as the show asks. Left today: {sats(Math.max(0, app.wallet.dailyBudgetSats - app.wallet.spentTodaySats))}.</p>
    <div class="row amounts">
      {#each AMOUNTS as a (a)}
        <button class="btn amount" class:on={amount === a} data-focusable data-autofocus={a === amount ? '' : undefined} onclick={() => (amount = a)}>{a.toLocaleString('en')}</button>
      {/each}
    </div>
    <div class="row">
      <button class="btn" data-focusable onclick={editMessage}><Icon name="transcript" />{message ? `“${message.slice(0, 40)}${message.length > 40 ? '…' : ''}”` : 'Add a message'}</button>
      {#if app.nostrPaired && app.nostrApproved}
        <button class="btn" class:on={alsoNostr} data-focusable onclick={() => (alsoNostr = !alsoNostr)}>Also post on Nostr: {alsoNostr ? 'Yes' : 'No'}</button>
      {/if}
    </div>
    {#if error}<p class="err">{error}</p>{/if}
    <div class="row">
      <button class="btn" data-focusable onclick={close}>Cancel</button>
      <button class="btn primary" data-focusable onclick={review}>Review {sats(amount)}</button>
    </div>
  {:else if step === 'review' && prepared}
    <p>Send <b class="amt">{sats(prepared.totalSats)}</b> to {show?.title ?? 'this show'}?</p>
    <ul class="splits">
      {#each prepared.splits as s, i (i)}<li><span>{s.name}</span><span>{sats(s.sats)}</span></li>{/each}
    </ul>
    {#if message}<p class="muted">Message: “{message}”</p>{/if}
    <p class="muted small">Left today after this: {sats(prepared.budgetLeftSats - prepared.totalSats)}. Lightning payments can't be undone.</p>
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
  .amt { color: var(--accent); font-size: 2.4rem; }
  .splits { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
  .splits li { display: flex; justify-content: space-between; gap: 2rem; padding: 0.8rem 1.4rem; border-radius: 0.8rem; background: var(--bg); }
  .bad { color: var(--danger); }
  .err { color: var(--danger); }
</style>
