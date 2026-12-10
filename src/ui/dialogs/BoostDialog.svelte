<script lang="ts">
  /**
   * A boost. By default it is paid by QR code: the server asks the show's Lightning address for
   * an invoice (checked in full there), the TV shows it, and the phone's wallet pays it (approved
   * there). The code is hidden when its time is up (timed on this PC's monotonic clock, not its
   * wall clock), on Back and on Home. "Paid" is said only with the recipient's proof. With a
   * wallet added and switched on, "Pay from wallet" reviews exactly who gets what, at which
   * address; that review's Send is the only thing that pays, through the single-use confirmation
   * the server handed out for it.
   */
  import { onMount, untrack } from 'svelte';
  import { QR_BOOSTS, WALLET } from '../../../shared/features.ts';
  import { ApiError, payApi } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import type { PaymentResult, PreparedPayment, QrInvoice, RecentBoost } from '../../../shared/payments.ts';
  import { boostDetails } from '../../lib/feed/payment-details.ts';
  import { channelGuidOf, named, rssChannel } from '../../lib/feed/strict.ts';
  import { MAX_FEED_CHARS } from '../../lib/feed/parse.ts';
  import { qrRecipient, UNUSABLE_MESSAGE, type ValueBlock } from '../../lib/value.ts';
  import type { EventTemplate } from 'nostr-tools/pure';
  import { sats } from '../actions.ts';
  import Icon from '../parts/Icon.svelte';
  import QrCode from '../parts/QrCode.svelte';
  import Frame from './Frame.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'boost' }> } = $props();
  // A dialog is made for one episode and never re-targeted.
  const { episode } = untrack(() => dialog);
  /** The show as the library has it now, else the one the dialog was opened with: its name. */
  const show = untrack(() => app.library.show(episode.showKey) ?? dialog.show);
  /**
   * The show's pinned feed identity, followed live: if it is found to have moved while this is
   * open (a refresh, or this dialog's own read), every way to pay goes at once.
   */
  const pin = $derived(app.library.pin(episode.showKey));
  const moved = $derived(!!pin?.moved);
  /**
   * Who to pay comes only from the feed, read and parsed afresh (by this version) when the dialog
   * opens: never from saved data (the library, the queue, history), whichever version saved it.
   * Until that is done there is nothing to choose; if it can't be done, nothing can be paid.
   */
  let check = $state<'checking' | 'failed' | 'untippable' | 'confirm' | 'done'>('checking');
  /**
   * A show whose feed address isn't known (an older version saved it without): this dialog's own
   * read of the feed, offered to the owner to confirm as the show's feed. Only a fresh read made
   * here, within the library's size limit and well-formed as written.
   */
  interface FeedOffer { fetched: { xml: string; finalUrl: string }; finalUrl: string; feedGuid?: string; host: string; title: string }
  let offer = $state.raw<FeedOffer | null>(null);
  /** Why it is untippable, when the reason is the feed's identity. */
  let why = $state<'other-feed' | 'moved' | 'not-pinned' | ''>('');
  let value = $state<ValueBlock | undefined>(undefined);
  let checks = 0;
  // Each way to pay only when it is unlocked in the build. The QR choice is named from the same
  // value block the QR request sends.
  const recipient = $derived(QR_BOOSTS && check === 'done' ? qrRecipient(value) : null);
  const AMOUNTS = [100, 500, 1000, 2100, 5000, 10000];

  let amount = $state(1000);
  let message = $state('');
  let alsoNostr = $state(false);
  /** The Nostr note, exactly as the review shows it: only that is posted, and only if all of it was paid. */
  let note = $state.raw<EventTemplate | null>(null);
  // A wallet payment that may or may not have gone is shown first, until the owner says.
  let step = $state<'unresolved' | 'choose' | 'qr' | 'paid' | 'review' | 'sending' | 'done'>(WALLET && app.wallet.unresolved?.length ? 'unresolved' : 'choose');
  let invoice = $state<QrInvoice | null>(null);
  /**
   * When the code goes: on this PC's monotonic clock, timed from when it was asked for (time on
   * the way only shortens it). It also goes at the ten-minute cap measured on both clocks, and
   * whenever the two clocks disagree (a sleep, or the PC's clock set): then nothing about the
   * invoice's time can be trusted. The TV never says an invoice expired or can't be paid: the PC's
   * clock may be wrong, and the phone may still pay it.
   */
  let showUntil = 0;
  /** When the code was asked for, on both clocks. */
  let askedMono = 0;
  let askedWall = 0;
  const DISPLAY_CAP_MS = 10 * 60_000;
  const CLOCKS_DISAGREE_MS = 5000;
  const HIDDEN = 'Code hidden. If you haven’t paid it, check your phone before making a new code.';
  let now = $state(performance.now());
  let busy = $state(false);
  let prepared = $state<PreparedPayment | null>(null);
  let result = $state<PaymentResult | null>(null);
  let error = $state('');
  let noteStatus = $state('');
  /** Boosts of this episode under way or in the last 24 hours: shown before a fresh Send. */
  let recent = $state<RecentBoost[]>([]);
  const recentText = (r: RecentBoost) => r.active
    ? `A boost of ${sats(r.totalSats)} to this episode is being sent now.`
    : `You boosted this episode ${r.minutesAgo < 1 ? 'just now' : r.minutesAgo < 60 ? `${r.minutesAgo} min ago` : `${Math.floor(r.minutesAgo / 60)} h ago`}: ${[
      r.paidSats ? `${sats(r.paidSats)} sent` : '', r.unknownSats ? `${sats(r.unknownSats)} not sure` : '', r.unpaidSats ? `${sats(r.unpaidSats)} not paid` : '',
    ].filter(Boolean).join(', ')}.`;
  let gone = false;

  const wallet = $derived(WALLET && app.wallet.configured && app.wallet.enabled);
  const unresolved = $derived(WALLET ? app.wallet.unresolved ?? [] : []);
  /** A node key shortened (start and end); a Lightning address in full. */
  /** When a boost began, as the owner would look for it in the wallet's history. */
  const when = (minutesAgo: number) => {
    const at = new Date(Date.now() - minutesAgo * 60_000);
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return minutesAgo < 24 * 60 ? `started ${time} (${minutesAgo < 1 ? 'just now' : minutesAgo < 60 ? `${minutesAgo} min ago` : `${Math.floor(minutesAgo / 60)} h ago`})` : `started ${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
  };
  const short = (address: string) => (/^0[23][0-9a-f]{64}$/i.test(address) ? `${address.slice(0, 10)}…${address.slice(-6)}` : address);

  /** The owner checked their wallet: it went through (it stays counted), or it didn't (released). */
  async function settle(id: string, wentThrough: boolean) {
    error = '';
    if (await app.walletCall(() => payApi.resolvePayment(id, wentThrough)) && !app.wallet.unresolved?.length) step = 'choose';
  }
  const left = $derived(invoice ? Math.max(0, Math.ceil((showUntil - now) / 1000)) : 0);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  function editMessage() {
    app.router.openDialog({
      kind: 'keyboard', title: 'Boost message', value: message, submitLabel: 'Done', hint: 'Optional. The podcaster sees it with your boost, if their wallet takes messages.',
      onSubmit: (v) => { message = v.slice(0, 500); app.router.closeDialog(); },
    });
  }

  /** The invoice for the phone to pay. The amount and message can't change while it is fetched. */
  async function showCode() {
    error = '';
    busy = true;
    if (check !== 'done' || !value || value.unusable) { busy = false; return; }
    const asked = { amount, message, address: recipient?.address };
    // Timed from when it was asked for, not when the answer came: time on the way only shortens it.
    const askedAt = performance.now(), askedAtWall = Date.now();
    try {
      const got = await payApi.qrInvoice({ sats: amount, message, value });
      const at = performance.now();
      if (gone || asked.amount !== amount || asked.message !== message || got.sats !== amount) return;
      // The code pays exactly who the button named, or it isn't shown.
      if (got.address !== asked.address || got.address !== recipient?.address) { error = 'That code was for someone other than the one shown. Try again.'; return; }
      askedMono = askedAt;
      askedWall = askedAtWall;
      showUntil = askedAt + Math.min(got.showForMs, got.expiresInMs, DISPLAY_CAP_MS);
      // The cap on both clocks, before it is first shown (an answer that came back very late).
      const leftOnWall = askedAtWall + DISPLAY_CAP_MS - Date.now();
      if (Math.min(showUntil - at, leftOnWall) <= 1000 || clocksDisagree()) { error = 'That code had too little time left. Make a new one.'; return; }
      now = at;
      invoice = got;
      step = 'qr';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; }
  }

  /** A sleep, or the PC's clock set, since the code was asked for. */
  function clocksDisagree(): boolean {
    return Math.abs((Date.now() - askedWall) - (performance.now() - askedMono)) > CLOCKS_DISAGREE_MS;
  }

  /** Time up, Back or Home: the code is not shown again. */
  function hideCode(next: typeof step = 'choose') {
    invoice = null;
    if (step === 'qr') step = next;
  }

  /**
   * The feed, read again (https on every hop) and parsed strictly now, for this dialog. Only this
   * exact episode in it will do, found by its whole guid: its own block (even an unusable one:
   * then nothing is paid), else the show's. If the feed can't be read, isn't well-formed XML, or
   * hasn't got exactly one such episode, there is nothing to pay.
   */
  async function checkDetails() {
    const mine = ++checks;
    check = 'checking';
    value = undefined;
    error = '';
    try {
      const fetched = await payApi.paymentFeed(episode.showKey);
      if (gone || mine !== checks) return;
      // What this read says of the feed goes into the pin first: another address or guid marks the
      // show moved (for good), wherever it is seen.
      app.library.observe(episode.showKey, { finalUrl: fetched.finalUrl, feedGuid: strictGuid(fetched.xml) });
      // No address pinned (and not moved): the owner may confirm this read as the show's feed.
      const now = untrack(() => pin);
      if (!now?.moved && !now?.finalUrl) {
        const read = offerOf(fetched);
        if (read) { offer = read; check = 'confirm'; return; }
      }
      settleCheck(fetched);
    } catch {
      if (!gone && mine === checks) check = 'failed';
    }
  }

  /** The pinned feed, and in it the episode as it was opened: its saved guid, unique, with its saved audio address. */
  function settleCheck(fetched: { xml: string; finalUrl: string }) {
    const found = boostDetails(fetched, untrack(() => pin), episode);
    if (!found.found) {
      why = found.reason === 'other-feed' || found.reason === 'moved' || found.reason === 'not-pinned' ? found.reason : '';
      check = found.reason === 'not-xml' || found.reason === 'not-a-feed' ? 'failed' : 'untippable';
      return;
    }
    value = found.value;
    check = 'done';
  }

  /** This read, as an offer to confirm: https, within the size limit, well-formed RSS as written. */
  function offerOf(fetched: { xml: string; finalUrl: string }): FeedOffer | null {
    if (!fetched.finalUrl.startsWith('https://') || fetched.xml.length > MAX_FEED_CHARS) return null;
    try {
      const doc = new DOMParser().parseFromString(fetched.xml, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) return null;
      const channel = rssChannel(doc);
      if (!channel) return null;
      const title = (named(channel, null, 'title')[0]?.textContent ?? '').trim().slice(0, 200);
      const feedGuid = channelGuidOf(channel);
      return { fetched, finalUrl: fetched.finalUrl, ...(feedGuid ? { feedGuid } : {}), host: new URL(fetched.finalUrl).host, title };
    } catch { return null; }
  }

  /** "Use this feed for tips": pinned from this dialog's read. Nothing is paid: the usual choices follow. */
  function confirmFeed() {
    const read = offer;
    offer = null;
    if (!read || gone || untrack(() => pin)?.moved) return;
    if (!app.library.confirmPin(episode.showKey, { finalUrl: read.finalUrl, feedGuid: read.feedGuid })) { check = 'untippable'; why = 'not-pinned'; return; }
    settleCheck(read.fetched);
  }

  /** The feed's strict podcast:guid (only of XML as written: the payment check parses it so too). */
  function strictGuid(xml: string): string | undefined {
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) return undefined;
      const channel = rssChannel(doc);
      return channel ? channelGuidOf(channel) : undefined;
    } catch { return undefined; }
  }

  /**
   * Moved while open: nothing more can be paid. A code on screen goes, a review is cancelled, and
   * it says why. A payment already sent is left to finish and be reported.
   */
  $effect(() => {
    if (!moved) return;
    untrack(() => {
      if (step === 'sending' || step === 'done' || step === 'paid') return;
      checks++; // a check under way is not used
      hideCode();
      if (prepared) void payApi.cancelBoost(prepared.confirmId).catch(() => undefined);
      prepared = null;
      note = null;
      value = undefined;
      offer = null;
      why = 'moved';
      check = 'untippable';
      step = 'choose';
    });
  });

  async function review() {
    error = '';
    busy = true;
    const asked = { amount, message };
    try {
      if (check !== 'done' || !value || value.unusable || gone) return;
      const got = await app.prepareBoost({ sats: amount, message, value, meta: app.meta(episode, show) });
      if (gone || asked.amount !== amount || asked.message !== message || got.totalSats > amount) { void payApi.cancelBoost(got.confirmId).catch(() => undefined); return; }
      prepared = got;
      note = alsoNostr && app.nostrPaired && app.nostrApproved ? app.boostTemplate(episode, show, got.totalSats, message) : null;
      recent = got.recent ?? [];
      step = 'review';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; }
  }

  function backToChoose() {
    if (prepared) void payApi.cancelBoost(prepared.confirmId).catch(() => undefined);
    prepared = null;
    note = null;
    step = 'choose';
  }

  async function send() {
    if (!prepared) return;
    // What the review showed: the note is posted as it is, or not at all.
    const shown = note, total = prepared.totalSats;
    step = 'sending';
    try {
      result = await app.confirmBoost(prepared.confirmId);
      step = 'done';
      if (shown && result.paidSats === total && !result.unknownSats) {
        noteStatus = 'Posting to Nostr (sign on your phone)…';
        app.nostr.publish(shown)
          .then(() => { noteStatus = 'Posted to Nostr.'; })
          .catch((e) => { noteStatus = `Not posted to Nostr: ${(e as Error).message}`; });
      } else if (shown) {
        noteStatus = 'Not posted to Nostr: not all of it was paid, so the note shown wouldn’t be true.';
      }
    } catch (e) {
      // 400: refused before anything was sent. Anything else (the server unreachable or failing
      // part-way): it can't be known whether money moved.
      error = e instanceof ApiError && e.status === 400 ? e.message : 'Not sure this went through: check your wallet before trying again.';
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
    // A wallet that is there but switched off: Settings is where it is switched on.
    const configured = app.wallet.configured;
    app.router.closeDialog(() => { app.router.openTab({ name: 'settings' }); if (!configured) app.router.openDialog({ kind: 'add-wallet' }); });
  }

  onMount(() => {
    app.router.whenLeaving(leave);
    void checkDetails();
    if (WALLET) void app.refreshWallet().then(() => { if (step === 'choose' && !busy && app.wallet.unresolved?.length) step = 'unresolved'; });
    if (WALLET && app.wallet.configured) void payApi.recentBoosts(app.meta(episode, show)).then((r) => { if (!gone && !prepared) recent = r.attempts; }).catch(() => undefined);
    // Home on the remote hides the app: the code goes with it.
    const hidden = () => { if (document.visibilityState === 'hidden' && !gone) close(); };
    document.addEventListener('visibilitychange', hidden);
    /** The invoices being asked about now (one check at a time each; a hidden code's doesn't hold up the next). */
    const asking = new Set<string>();
    /** The code's time up (its deadline, the cap on either clock, or the clocks disagreeing)? Then it goes. */
    const timeUp = () => {
      now = performance.now();
      if (!invoice) return true;
      const capped = now - askedMono >= DISPLAY_CAP_MS || Date.now() - askedWall >= DISPLAY_CAP_MS;
      if (now < showUntil && !capped && !clocksDisagree()) return false;
      hideCode();
      error = HIDDEN;
      return true;
    };
    // Back from a sleep or a hidden window: checked at once, not at the next tick.
    const resumed = () => { if (document.visibilityState !== 'hidden') timeUp(); };
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('focus', resumed);
    window.addEventListener('pageshow', resumed);
    const timer = setInterval(async () => {
      if (timeUp() || !invoice) return;
      // The recipient can say when it is paid (LUD-21): ask every few seconds.
      if (!invoice.verifiable || asking.has(invoice.id) || Math.floor(now / 1000) % 3) return;
      const id = invoice.id;
      asking.add(id);
      try { if ((await payApi.qrPaid(id)).paid && invoice?.id === id) hideCode('paid'); } catch { /* ask again */ } finally { asking.delete(id); }
    }, 1000);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('visibilitychange', resumed);
      window.removeEventListener('focus', resumed);
      window.removeEventListener('pageshow', resumed);
      leave();
    };
  });
</script>

<Frame title="Boost “{episode.title}”" wide>
  {#if step === 'unresolved' && unresolved.length}
    <p>Not sure {unresolved.length === 1 ? 'this payment' : 'these payments'} from your wallet went through. {unresolved.length === 1 ? 'It counts' : 'They count'} against the daily budget until you check your wallet.</p>
    <ul class="splits unresolved">
      {#each unresolved as u (u.id)}
        <li>
          <span>{u.name}{#if u.address}{' '}<span class="muted small address">{short(u.address)}{#if u.account}{' · '}account {u.account}{/if}</span>{/if}: {sats(u.sats)}
            <br /><span class="muted small">{u.title} · {when(u.minutesAgo)}</span>
            <br /><span class="muted small address">Payment hash {u.ref}</span></span>
          <span class="row">
            <button class="btn" data-focusable data-key="ur-went-{u.id}" onclick={() => settle(u.id, true)}>It went through</button>
            <button class="btn" data-focusable data-key="ur-not-{u.id}" onclick={() => settle(u.id, false)}>I checked my wallet: it didn’t go through</button>
          </span>
        </li>
      {/each}
    </ul>
    {#if error}<p class="err">{error}</p>{/if}
    <button class="btn primary" data-focusable data-autofocus data-key="ur-later" onclick={() => (step = 'choose')}>Decide later</button>
  {:else if check === 'checking'}
    <p class="muted" aria-busy="true">Checking payment details…</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if check === 'confirm' && offer}
    <p>Tips need this show’s feed confirmed.</p>
    <p class="muted" data-key="boost-feed">Feed: <b>{offer.host}</b>{#if offer.title}, “{offer.title}”{/if}</p>
    <p class="muted small">An earlier version didn’t keep where this show’s feed comes from. If this is the show you subscribed to, its feed decides who is paid from now on, and tips stop if it ever moves.</p>
    <div class="row">
      <button class="btn primary" data-focusable data-autofocus data-key="boost-confirm-feed" onclick={confirmFeed}>Use this feed for tips</button>
      <button class="btn" data-focusable data-key="boost-confirm-cancel" onclick={close}>Cancel</button>
    </div>
  {:else if check === 'untippable'}
    {#if why === 'moved'}
      <p>This show’s feed has moved, so tips are off for it.</p>
      <p class="muted small">Its address now leads to a different feed from the one this show was first read from.</p>
    {:else}
      <p>This episode can’t be tipped from here.</p>
      <p class="muted small">{why === 'not-pinned' ? 'Sofa doesn’t know which feed this show was first read from, and its feed couldn’t be read well enough to confirm it here.' : why === 'other-feed' ? 'Its feed was read from somewhere other than where this show was first read from.' : 'Its feed has no single item with both its id and its audio address, or that item’s payment details are given more than once.'}</p>
    {/if}
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if check === 'failed'}
    <p>Couldn’t check this episode’s payment details. Try again.</p>
    <div class="row">
      <button class="btn primary" data-focusable data-autofocus data-key="boost-recheck" onclick={checkDetails}>Try again</button>
      <button class="btn" data-focusable onclick={close}>Close</button>
    </div>
  {:else if value?.unusable}
    <!-- The episode names who to pay, but none can be: nothing is paid (not even to the show's recipients). -->
    <p>{UNUSABLE_MESSAGE}.</p>
    <p class="muted small">Its own payment details name recipients that can’t be paid as written, so this episode can’t be boosted.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if !value}
    <p class="muted">This episode does not take Lightning payments.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if !recipient && !wallet && !WALLET}
    <p>This show can’t be boosted by QR code.</p>
    <p class="muted small">Its recipients can only be paid by keysend, from a wallet, which this version of Sofa Podcasts can’t do yet.</p>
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
      {#if recipient}Boost to <b>{recipient.name || recipient.address}</b> ({recipient.address}), paid with your phone’s wallet.{:else}Paid from your wallet.{/if}
      {#if wallet}From the wallet, it is split between {value.recipients.length} recipient{value.recipients.length === 1 ? '' : 's'} as the show asks.{/if}
    </p>
    <div class="row amounts">
      {#each AMOUNTS as a (a)}
        <button class="btn amount" class:on={amount === a} data-focusable data-autofocus={a === amount ? '' : undefined} disabled={busy} onclick={() => (amount = a)}>{a.toLocaleString('en')}</button>
      {/each}
    </div>
    <div class="row">
      <button class="btn" data-focusable disabled={busy} onclick={editMessage}><Icon name="transcript" />{message ? `“${message.slice(0, 40)}${message.length > 40 ? '…' : ''}”` : 'Add a message'}</button>
      {#if wallet && app.nostrPaired && app.nostrApproved}
        <button class="btn" class:on={alsoNostr} data-focusable onclick={() => (alsoNostr = !alsoNostr)}>Also post on Nostr: {alsoNostr ? 'Yes' : 'No'}</button>
      {/if}
    </div>
    {#if wallet}{#each recent as r, i (i)}<p class="warn">{recentText(r)}</p>{/each}{/if}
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
        <p class="muted small address">{invoice.address}</p>
        <p class="muted">Scan it with your phone’s wallet and approve it there.</p>
        <p class="muted small">{invoice.verifiable ? 'This screen will say when the recipient confirms it is paid.' : 'Paid on your phone? Thanks!'} The code goes in {clock(left)}.</p>
        <!-- Hiding the code cancels nothing: a phone that scanned it may still pay it. -->
        <button class="btn" data-focusable data-autofocus data-key="boost-qr-done" onclick={() => { hideCode(); error = HIDDEN; }}>Hide code</button>
      </div>
    </div>
  {:else if step === 'paid'}
    <p>Paid. Thank you for supporting the show.</p>
    <button class="btn primary" data-focusable data-autofocus onclick={close}>Done</button>
  {:else if step === 'review' && prepared}
    <p>Send <b class="amt">{sats(prepared.totalSats)}</b> to {show?.title ?? 'this show'}?</p>
    <ul class="splits">
      {#each prepared.splits as s, i (i)}<li><span>{s.name} <span class="muted small address">{short(s.address)}{#if s.account}{' · '}account {s.account}{/if}</span></span><span>{sats(s.sats)}</span></li>{/each}
    </ul>
    {#if message}<p class="muted">Message: “{message}”</p>{/if}
    {#if note}
      <p class="muted small">Once it is all paid, this is posted on Nostr, exactly (public and permanent; your phone signs it):</p>
      <pre class="note" data-key="boost-note">{note.content}</pre>
    {/if}
    {#each recent as r, i (i)}<p class="warn" data-key="boost-recent">{recentText(r)}</p>{/each}
    <p class="muted small">Left in the daily budget after this: {sats(prepared.budgetLeftSats - prepared.totalSats)} (tips, not counting network fees). Lightning payments can't be undone.</p>
    <div class="row">
      <!-- Back has focus first: OK alone never sends money. -->
      <button class="btn" data-focusable data-autofocus onclick={backToChoose}>Back</button>
      <button class="btn primary danger" data-focusable onclick={send}><Icon name="bolt" />Send {sats(prepared.totalSats)}{note ? ' and post' : ''}</button>
    </div>
  {:else if step === 'sending'}
    <p class="muted">Sending through your wallet…</p>
  {:else if result}
    <p>{result.unknownSats ? 'Not sure all of it went through: check your wallet before trying again.' : result.paidSats ? `Sent ${sats(result.paidSats)}. Thank you for supporting the show.` : 'Not paid.'}</p>
    <ul class="splits">
      {#each result.outcomes as o, i (i)}<li class:bad={o.status !== 'paid'}><span>{o.name}</span><span>{o.status === 'paid' ? sats(o.sats) : `${sats(o.sats)}: ${o.note}`}</span></li>{/each}
    </ul>
    {#if noteStatus}<p class="muted small">{noteStatus}</p>{/if}
    <button class="btn primary" data-focusable data-autofocus onclick={close}>Done</button>
  {/if}
</Frame>

<style>
  .amounts { gap: 1rem; }
  .note { white-space: pre-wrap; font-family: var(--sans); font-size: 1.6rem; padding: 1.2rem 1.6rem; margin: 0; border-radius: var(--radius); background: var(--bg); }
  .amount { min-width: 9rem; justify-content: center; font-variant-numeric: tabular-nums; }
  .amt { font-size: 2.4rem; }
  .pay { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .side { display: grid; gap: 1.4rem; justify-items: start; }
  .splits { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
  .splits li { display: flex; justify-content: space-between; gap: 2rem; padding: 0.8rem 1.4rem; border-radius: 0.8rem; background: var(--bg); }
  .bad { color: var(--danger); }
  .address { overflow-wrap: anywhere; }
  .unresolved li { flex-wrap: wrap; gap: 1rem; }
  .warn { font-weight: 600; }
  .err { color: var(--danger); }
</style>
