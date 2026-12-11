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
  import { QR_BOOSTS, WALLET, ZAPS } from '../../../shared/features.ts';
  import { ApiError, qrApi, walletApi, zapApi } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { cleanBoostMessage, type PaymentResult, type PreparedPayment, type QrInvoice, type RecentBoost, type ZapTarget } from '../../../shared/payments.ts';
  import { idsWithin, narrowZapIds, planZap, publicZapIds, signZap, zapCategories, zapDisclosure, zapIdsOf, type ZapCategory } from '../../lib/nostr/zap.ts';
  import { comments } from '../comments.ts';
  import { episodeDetails, readPaymentFeed, sameFeed, type FeedRead } from '../../lib/feed/payment-details.ts';
  import { TipFeedChanged, type TipFeed } from '../../lib/feed/tip-feeds.ts';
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
   * Who to pay comes only from the feed, read and parsed afresh (by this version) when the dialog
   * opens: never from saved data (the library, the queue, history), whichever version saved it.
   * And only from the feed the owner confirmed for this show's tips (TipFeeds): a read that isn't
   * exactly that one is shown to them to confirm first. Until all that is done there is nothing to
   * choose; if it can't be done, nothing can be paid.
   */
  let check = $state<'checking' | 'failed' | 'untippable' | 'confirm' | 'not-saved' | 'done'>('checking');
  /** This dialog's read, offered to the owner: first for this show, or the feed has changed since they confirmed one. */
  let offer = $state.raw<FeedRead | null>(null);
  let changed = $state(false);
  /** What was saved when the owner was asked (none: the first time): the confirm saves only over exactly that. */
  let offerBasedOn: TipFeed | undefined;
  /** The read in use: the confirmed feed, as read here. Everything paid comes from it. */
  let read: FeedRead | null = null;
  /** Why it is untippable, when the reason is the feed itself. */
  let why = $state<'too-big' | 'not-https' | ''>('');
  let value = $state<ValueBlock | undefined>(undefined);
  let checks = 0;
  // Each way to pay only when it is unlocked in the build. The QR choice is named from the same
  // value block the QR request sends.
  const recipient = $derived(QR_BOOSTS && check === 'done' ? qrRecipient(value) : null);
  const AMOUNTS = [100, 500, 1000, 2100, 5000, 10000];

  /**
   * ZAPS: a QR boost goes as a zap (NIP-57) when the recipient's Lightning address takes zaps and
   * names their Nostr account, and a signer is paired with posting approved. Otherwise, or if
   * anything on the way fails, it is a plain boost, and is called one. "Zap" is said only when it
   * can be one; the code itself says which it is (`invoice.zap`).
   */
  let amount = $state(1000);
  let message = $state('');
  let zapTarget = $state.raw<ZapTarget | null>(null);
  /**
   * The episode's and show's ids, only as they may be said in public (as comments name them), as
   * the show's permission stands now: on screen it follows the comments store, and just before
   * signing it is read again from storage (another tab may have withdrawn it).
   */
  const zapIdsNow = () => (ZAPS ? publicZapIds(episode, show, (key) => comments.idsArePublic(key)) : {});
  /** The zap request this boost would sign (relays and all), or null: then it is a plain boost. */
  /** The Nostr pairing (signed-in account) this dialog was opened for: a zap is only ever for it. */
  const openedFor = untrack(() => app.pairing);
  const zapPlan = (now: number, ids = zapIdsNow()) => (ZAPS ? planZap({ enabled: ZAPS, target: zapTarget, address: recipient?.address, paired: app.nostrPaired && app.pairing === openedFor, approved: app.nostrApproved, relays: app.relaysKnown ? app.config.nostrRelays : [], sats: amount, message, ...ids, now }) : null);
  /**
   * The message as last edited was said to be public if this is a zap (its editor's hint said so).
   * A message whose editor didn't say that is never signed: the boost stays a plain one.
   */
  let messageDisclosed = $state(false);
  /** The zap target is being looked up: it could still become a zap. */
  let zapLookupPending = $state(false);
  /** What the screen says: "Zap" only when a zap request can really be made. */
  const zapShown = $derived(ZAPS && (!cleanBoostMessage(message) || messageDisclosed) ? zapPlan(0) : null);
  const canZap = $derived(ZAPS && !!zapShown);
  /** The first zap is public: said until a zap's code has been shown once. */
  /**
   * What the notice has said will be public, by kind (account and amount, message, show, episode).
   * It is said again whenever a zap would first make a kind public that it hasn't said yet.
   */
  const ZAP_NOTICE_SEEN = 'sofa-podcasts:zap-public-seen';
  const readSeen = (): ZapCategory[] => {
    try { const v = JSON.parse(localStorage.getItem(ZAP_NOTICE_SEEN) ?? '[]') as unknown; return Array.isArray(v) ? v.filter((c): c is ZapCategory => typeof c === 'string') : []; } catch { return []; }
  };
  let zapSeen = $state<ZapCategory[]>(ZAPS ? readSeen() : []);
  const zapNoticeDue = $derived(ZAPS && !!zapShown && zapCategories(zapShown).some((c) => !zapSeen.includes(c)));
  function noteSeen(categories: ZapCategory[]) {
    zapSeen = [...new Set([...readSeen(), ...zapSeen, ...categories])];
    try { localStorage.setItem(ZAP_NOTICE_SEEN, JSON.stringify(zapSeen)); } catch { /* said again next time */ }
  }
  /** Waiting for the phone's signer: Back stops the wait (and no zap is made). */
  let signing = $state(false);
  let signAbort: AbortController | null = null;
  if (ZAPS) {
    $effect(() => {
      const address = recipient?.address, block = value;
      zapTarget = null;
      zapLookupPending = false;
      if (!address || !block || !app.nostrPaired || !app.nostrApproved) return;
      let current = true;
      zapLookupPending = true;
      void zapApi.zapTarget(block).then((r) => { if (current && r.target?.address === address) zapTarget = r.target; }).catch(() => undefined)
        .finally(() => { if (current) zapLookupPending = false; });
      return () => { current = false; };
    });
  }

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
  /**
   * A wallet payment that may have gone: said on its own line whatever the feed check now says,
   * kept through a fresh read and after it, until the dialog closes. Nothing else replaces it.
   */
  let walletNotice = $state('');
  /** Why a code was taken away (or not shown): its own line, apart from the wallet's. */
  let codeNotice = $state('');
  /** Why the code on screen is a plain boost though Zap was asked for (with the code: set as it is shown). */
  let zapNote = $state('');
  /**
   * Once a code that was on screen has been hidden (for any reason but "paid"), the phone may
   * still have it: this warning then stays, on its own line, until the dialog closes. Nothing
   * replaces or clears it, and no retry advice is given beside it.
   */
  let phoneWarning = $state('');
  /**
   * While the phone warning shows, every failure keeps its reason but gives no retry advice ("Try
   * again.", "Make a new one."): the phone may still have a code that can be paid.
   */
  function noRetry(message: string): string {
    if (!phoneWarning) return message;
    return message.replace(/,\s*try again\s*\.?\s*$/i, '.').replace(/\s*(?:try again|make a new (?:one|code))\b[^.]*\.?\s*$/i, '').trim();
  }
  /** A code that was on screen has gone: warn about the phone (the first such warning stays). */
  function codeHidden(warning: string) { if (!phoneWarning) phoneWarning = warning; }
  /** The saved tip feed couldn't be read: "try again" only while no code has been hidden. */
  const cantCheck = () => (phoneWarning ? CANT_CHECK_PLAIN : CANT_CHECK);
  const MAY_HAVE_GONE = 'This may have gone through: check your wallet before trying again.';
  /** The saved tip feed couldn't be read: nothing is known to have changed, but nothing is shown or paid on a guess. */
  const CANT_CHECK = 'Couldn’t check the saved tip feed, try again.';
  const CANT_CHECK_PLAIN = 'Couldn’t check the saved tip feed.';
  const FEED_CHANGED_PLAIN = 'The feed confirmed for this show’s tips changed.';
  /** A code that was on screen, hidden because the saved tip feed couldn't be read: the phone may have it. */
  const CODE_HIDDEN_UNCHECKED = 'Code hidden because Sofa couldn’t check the saved tip feed. If you scanned it, check your phone before making another code.';
  const CODE_HIDDEN = 'Code hidden: the feed confirmed for this show’s tips changed. If you scanned it, check your phone before paying.';
  const CODE_NOT_SHOWN = 'The feed confirmed for this show’s tips changed, so that code isn’t shown. If you scanned one, check your phone before paying.';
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
    if (await app.walletCall(() => walletApi.resolvePayment(id, wentThrough)) && !app.wallet.unresolved?.length) step = 'choose';
  }
  const left = $derived(invoice ? Math.max(0, Math.ceil((showUntil - now) / 1000)) : 0);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  const MESSAGE_HINT = 'Optional. The podcaster sees it with your boost, if their wallet takes messages.';
  const MESSAGE_HINT_ZAP = 'Optional. As a zap it is public on Nostr, with your account, as well as going to the podcaster.';
  const MESSAGE_HINT_MAYBE_ZAP = 'Optional. The podcaster sees it, and if this becomes a zap it is also public on Nostr with your account.';
  function editMessage() {
    // Said as it stands when the editor opens: a zap, possibly one (still being looked up), or not.
    const couldZap = ZAPS && !!recipient && app.nostrPaired && app.nostrApproved && zapLookupPending;
    const hint = ZAPS && zapPlan(0) ? MESSAGE_HINT_ZAP : couldZap ? MESSAGE_HINT_MAYBE_ZAP : MESSAGE_HINT;
    app.router.openDialog({
      kind: 'keyboard', title: 'Boost message', value: message, submitLabel: 'Done', hint,
      onSubmit: (v) => { message = v.slice(0, 500); messageDisclosed = hint !== MESSAGE_HINT; app.router.closeDialog(); },
    });
  }

  /** The invoice for the phone to pay. The amount and message can't change while it is fetched. */
  async function showCode() {
    if (busy) return;
    // Zap or Boost is what the screen said when OK was pressed: a zap target that arrives after
    // that never turns a "Boost" into a signature.
    const asZap = ZAPS && canZap;
    // The ids of the very request the screen (and its notice) shows now: the most that may be
    // signed. The checks before and after signing only remove.
    const disclosedIds = asZap && zapShown ? zapIdsOf(zapShown) : {};
    error = '';
    busy = true;
    if (check !== 'done' || !value || value.unusable || !(await stillConfirmed())) { busy = false; return; }
    const asked = { amount, message, address: recipient?.address };
    try {
      const using = read;
      // A zap if it was one on screen: the phone's signer signs the request first. Anything short
      // of that, and it goes as a plain boost.
      let zap: string | null = null;
      let zapped: ZapCategory[] = [];
      let waited = false;
      let unsigned = false;
      let noAnswer = false;
      // Still signed in to the account the dialog was opened for (read from storage now)?
      if (asZap && app.stillSignedIn(openedFor)) {
        // Permission for the ids read again now, from storage: withdrawn since, they're left out;
        // granted since (not shown at OK), they still aren't named.
        const template = zapPlan(Date.now(), narrowZapIds(disclosedIds, zapIdsNow()));
        if (template) {
          signing = true;
          waited = true;
          signAbort = new AbortController();
          ({ zap, noAnswer } = await signZap(template, (t, o) => app.nostr.sign(t, o), { signal: signAbort.signal }));
          signing = false;
          signAbort = null;
          if (gone) return;
          // Refused or timed out: a signer paired before zaps came may never have been allowed to
          // sign one (kind 9734). It still goes, as a plain boost. Which of the two it was is this
          // attempt's: an earlier one timing out says nothing about a no now.
          unsigned = !zap;
          zapped = zapCategories(template);
        }
      }
      if (waited) {
        // After any wait for the phone (signed, declined, timed out): before anything goes to the
        // recipient, everything again. The tip feed and who it pays must be the same, or nothing
        // is sent at all, zap or plain.
        const tipFeed = read !== using ? 'changed' : await confirmedIs(using);
        if (gone) return;
        if (tipFeed !== 'same' || recipient?.address !== asked.address) {
          // No code was asked for: there is none on the phone to warn about.
          if (tipFeed === 'unknown') { codeNotice = cantCheck(); return; }
          codeNotice = FEED_CHANGED_PLAIN;
          void checkDetails();
          return;
        }
        // Signed out since, posting no longer approved, or the ids' permission withdrawn while the
        // phone was signing: that signature is not used, and it goes as a plain boost.
        if (zap && (!app.stillSignedIn(openedFor) || !app.nostrApproved || !idsWithin(zapIdsOf(JSON.parse(zap) as EventTemplate), narrowZapIds(disclosedIds, zapIdsNow())))) { zap = null; zapped = []; }
      }
      // Timed from when it was asked for (after any signing), not when the answer came: time on
      // the way only shortens it.
      const askedAt = performance.now(), askedAtWall = Date.now();
      const got = await qrApi.qrInvoice({ sats: amount, message, value, ...(zap ? { zap } : {}) });
      // Signed in as someone else while it was asked for (here or in another window): the code is
      // never shown, and the dialog goes. Read from storage, in case this window hasn't heard yet:
      // a zap or a plain boost (a declined signature's fallback) alike, once the phone was asked.
      const switched = () => !gone && !!openedFor && (app.pairing !== openedFor || ((!!zap || waited) && !app.stillSignedIn(openedFor)));
      if (switched()) { accountChanged(); return; }
      // The feed confirmed for tips changed while it was asked for: this code isn't shown.
      const tipFeed = gone ? 'same' : read !== using ? 'changed' : await confirmedIs(using);
      if (!gone && tipFeed !== 'same') {
        if (tipFeed === 'unknown') { codeNotice = cantCheck(); return; }
        codeNotice = phoneWarning ? FEED_CHANGED_PLAIN : CODE_NOT_SHOWN;
        void checkDetails();
        return;
      }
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
      // And once more, after the last wait (the feed check): the very moment before it is shown.
      if (switched()) { accountChanged(); return; }
      now = at;
      invoice = got;
      if (ZAPS && got.zap) noteSeen(zapped);
      // As a plain boost, the message goes as the invoice's comment, which the recipient may cut
      // short or not take at all (commentAllowed): said when there is one.
      const fallback = !ZAPS || got.zap ? ''
        : got.zapRefused ? ZAP_NOT_ACCEPTED
        : unsigned ? (noAnswer ? ZAP_PHONE_AWAY : ZAP_NOT_SIGNED)
        : '';
      zapNote = fallback && asked.message.trim() ? `${fallback} ${MESSAGE_MAY_BE_CUT}` : fallback;
      codeNotice = ''; // a code that can be vouched for is on screen now
      step = 'qr';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; signing = false; signAbort = null; }
  }

  /** A sleep, or the PC's clock set, since the code was asked for. */
  function clocksDisagree(): boolean {
    return Math.abs((Date.now() - askedWall) - (performance.now() - askedMono)) > CLOCKS_DISAGREE_MS;
  }

  // The code on screen is not yet paid or sent: these say what it is.
  const ZAP_NOT_ACCEPTED = 'This code is a plain boost, not a zap: the recipient’s server didn’t accept the zap.';
  const ZAP_NOT_SIGNED = 'This code is a plain boost: your phone didn’t sign the zap. If your phone didn’t ask you, sign out here on the TV and sign in again, then approve on your phone, to allow zaps.';
  const ZAP_PHONE_AWAY = 'This code is a plain boost: your phone didn’t answer. If you removed Sofa from your signer, pair again.';
  const MESSAGE_MAY_BE_CUT = 'Your message may be shortened or left out.';

  /** Time up, Back or Home: the code is not shown again. */
  function hideCode(next: typeof step = 'choose') {
    invoice = null;
    if (step === 'qr') step = next;
  }

  /**
   * The feed, read again (https on every hop) and parsed strictly now, for this dialog: its size
   * first (too big, and it is never parsed), then one parse for both its identity and who to pay.
   * Not exactly the feed confirmed for this show's tips (or none confirmed yet): the owner is asked.
   * Then only this exact episode in it will do, found by its whole guid: its own block (even an
   * unusable one: then nothing is paid), else the show's. If the feed can't be read, isn't
   * well-formed XML, or hasn't got exactly one such episode, there is nothing to pay.
   */
  async function checkDetails() {
    const mine = ++checks;
    check = 'checking';
    value = undefined;
    read = null;
    offer = null;
    why = '';
    error = '';
    try {
      const fetched = await qrApi.paymentFeed(episode.showKey);
      if (gone || mine !== checks) return;
      const got = readPaymentFeed(fetched);
      if (typeof got === 'string') {
        why = got === 'too-big' || got === 'not-https' ? got : '';
        check = why ? 'untippable' : 'failed';
        return;
      }
      const confirmed = await app.tipFeeds.get(episode.showKey);
      if (gone || mine !== checks) return;
      if (!sameFeed(confirmed, got)) { offer = got; offerBasedOn = confirmed; changed = !!confirmed; check = 'confirm'; return; }
      settleCheck(got);
    } catch {
      if (!gone && mine === checks) check = 'failed';
    }
  }

  /** In the confirmed read, the episode as it was opened: its saved guid, unique, with its saved audio address. */
  function settleCheck(got: FeedRead) {
    const found = episodeDetails(got.channel, { guid: episode.guid, audioUrl: episode.enclosure.url });
    if (!found.found) { check = 'untippable'; return; }
    read = got;
    value = found.value;
    check = 'done';
  }

  /**
   * "Use this feed for tips": saved as the show's tip feed, and only once that is saved does
   * anything follow (the usual choices; nothing is paid in this step). Saved only over what was
   * saved when the owner was asked: if another feed was confirmed meanwhile, nothing is saved and
   * the feed is read afresh, so the owner sees the prompt as it is now. Not saved: says so, and stops.
   */
  async function confirmFeed() {
    const got = offer, basedOn = offerBasedOn, mine = checks;
    if (!got || gone || busy) return;
    busy = true;
    try {
      await app.tipFeeds.confirm(episode.showKey, { finalUrl: got.finalUrl, feedGuid: got.feedGuid }, basedOn);
    } catch (e) {
      if (!gone && mine === checks) {
        offer = null;
        if (e instanceof TipFeedChanged) void checkDetails();
        else check = 'not-saved';
      }
      return;
    } finally { busy = false; }
    if (gone || mine !== checks) return;
    offer = null;
    settleCheck(got);
  }

  /**
   * Before every payment action: the feed in use is still exactly the one confirmed for this show
   * (read from storage afresh: another dialog may have confirmed another meanwhile). If not, it
   * reads the feed afresh (asking the owner again if it differs), and nothing is paid now.
   */
  async function stillConfirmed(): Promise<boolean> {
    const using = read;
    const tipFeed = await confirmedIs(using);
    if (gone) return false;
    if (tipFeed === 'unknown' && read === using) { error = cantCheck(); return false; } // nothing paid; the owner can try again
    if (tipFeed === 'same' && using && read === using && check === 'done') return true;
    void checkDetails();
    return false;
  }

  /** Is `using` (a read) exactly the feed saved as confirmed for this show now? `unknown`: the saved one couldn't be read. */
  async function confirmedIs(using: FeedRead | null): Promise<'same' | 'changed' | 'unknown'> {
    if (!using) return 'changed';
    let confirmed;
    try { confirmed = await app.tipFeeds.get(episode.showKey); } catch { return 'unknown'; }
    // Read fine now: a passing "couldn't check, try again" is over (a hidden code's warning stays).
    if (codeNotice === CANT_CHECK || codeNotice === CANT_CHECK_PLAIN) codeNotice = '';
    if (error === CANT_CHECK || error === CANT_CHECK_PLAIN) error = '';
    return sameFeed(confirmed, using) ? 'same' : 'changed';
  }

  async function review() {
    if (busy) return;
    error = '';
    busy = true;
    const asked = { amount, message };
    try {
      if (check !== 'done' || !value || value.unusable || gone || !(await stillConfirmed())) return;
      const got = await app.prepareBoost({ sats: amount, message, value, meta: app.meta(episode, show) });
      if (gone || asked.amount !== amount || asked.message !== message || got.totalSats > amount) { void walletApi.cancelBoost(got.confirmId).catch(() => undefined); return; }
      prepared = got;
      note = alsoNostr && app.nostrPaired && app.nostrApproved ? app.boostTemplate(episode, show, got.totalSats, message) : null;
      recent = got.recent ?? [];
      step = 'review';
    } catch (e) {
      error = (e as Error).message;
    } finally { busy = false; }
  }

  function backToChoose() {
    if (prepared) void walletApi.cancelBoost(prepared.confirmId).catch(() => undefined);
    prepared = null;
    note = null;
    step = 'choose';
  }

  async function send() {
    if (!prepared || busy) return;
    // What the review showed: the note is posted as it is, or not at all.
    const shown = note, total = prepared.totalSats, confirmId = prepared.confirmId;
    busy = true;
    const ok = await stillConfirmed();
    busy = false;
    if (!ok) {
      // The confirmed feed changed since the review: nothing is sent; a fresh read is under way.
      void walletApi.cancelBoost(confirmId).catch(() => undefined);
      prepared = null;
      note = null;
      step = 'choose';
      return;
    }
    if (gone || prepared?.confirmId !== confirmId) return;
    step = 'sending';
    try {
      result = await app.confirmBoost(confirmId);
      step = 'done';
      if (shown && result.paidSats === total && !result.unknownSats) {
        // Only as the account the dialog was opened for: signed in as another since, its phone is
        // never even asked (checked before signing), and nothing is posted (checked after).
        if (!app.stillSignedIn(openedFor)) noteStatus = 'Not posted to Nostr: the signed-in account changed.';
        else {
          noteStatus = 'Posting to Nostr (sign on your phone)…';
          app.nostr.publish(shown, { stillFor: () => app.stillSignedIn(openedFor) })
            .then(() => { noteStatus = 'Posted to Nostr.'; })
            .catch((e) => { noteStatus = `Not posted to Nostr: ${(e as Error).message}`; });
        }
      } else if (shown) {
        noteStatus = 'Not posted to Nostr: not all of it was paid, so the note shown wouldn’t be true.';
      }
    } catch (e) {
      // 400: refused before anything was sent. Anything else (the server unreachable or failing
      // part-way): it can't be known whether money moved.
      const refused = e instanceof ApiError && e.status === 400 ? e.message : '';
      // Anything but a refusal: it may have gone. Said until the dialog closes, whatever the read says next.
      if (!refused) walletNotice = MAY_HAVE_GONE;
      prepared = null;
      note = null;
      step = 'choose';
      // Never back to the old choices: the feed is read afresh (and checked against the confirmed one) first.
      if (!gone) void checkDetails();
      error = refused;
    }
  }

  function leave() {
    if (gone) return;
    gone = true;
    signAbort?.abort();
    hideCode();
    if (WALLET && prepared && step === 'review') void walletApi.cancelBoost(prepared.confirmId).catch(() => undefined);
  }

  function close() {
    leave();
    app.router.closeDialog();
  }

  /**
   * Signed in as another account, or signed out, since this was opened (here or in another
   * window): a code on screen goes (a zap in it was signed as the account before), anything still
   * being asked for is dropped, and the dialog closes, with whatever was opened over it.
   */
  function accountChanged() {
    if (gone) return;
    const index = app.router.dialogs.findIndex((d) => d.dialog === dialog);
    leave();
    if (index >= 0) app.router.closeDialogsFrom(index);
    app.toast('Signed-in account changed');
  }
  $effect(() => {
    if (openedFor && app.pairing !== openedFor) untrack(accountChanged);
  });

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
    if (WALLET && app.wallet.configured) void walletApi.recentBoosts(app.meta(episode, show)).then((r) => { if (!gone && !prepared) recent = r.attempts; }).catch(() => undefined);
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
      codeHidden(HIDDEN);
      return true;
    };
    // Back from a sleep or a hidden window: checked at once, not at the next tick.
    const resumed = () => { if (document.visibilityState !== 'hidden') timeUp(); };
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('focus', resumed);
    window.addEventListener('pageshow', resumed);
    /** A check of the confirmed feed under way (one at a time). */
    let checkingFeed = false;
    const timer = setInterval(async () => {
      if (timeUp() || !invoice) return;
      // While a code is shown: if the feed confirmed for this show's tips changes, it goes, and it says why.
      if (!checkingFeed) {
        checkingFeed = true;
        const shown = invoice.id, using = read;
        void confirmedIs(using).then((tipFeed) => {
          if (tipFeed === 'same' || gone || invoice?.id !== shown) return;
          hideCode();
          // Couldn't read it: the code goes (it can't be vouched for), but nothing is said to have
          // changed; and since it was on screen, the phone may have it: check before another.
          if (tipFeed === 'unknown') {
            if (phoneWarning) codeNotice = CANT_CHECK_PLAIN;
            codeHidden(CODE_HIDDEN_UNCHECKED);
            return;
          }
          if (phoneWarning) codeNotice = FEED_CHANGED_PLAIN;
          codeHidden(CODE_HIDDEN);
          void checkDetails();
        }).finally(() => { checkingFeed = false; });
      }
      // The recipient can say when it is paid (LUD-21): ask every few seconds.
      if (!invoice.verifiable || asking.has(invoice.id) || Math.floor(now / 1000) % 3) return;
      const id = invoice.id;
      asking.add(id);
      try { if ((await qrApi.qrPaid(id)).paid && invoice?.id === id) hideCode('paid'); } catch { /* ask again */ } finally { asking.delete(id); }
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
  {#if walletNotice}<p class="warn" data-key="boost-notice" role="status">{walletNotice}</p>{/if}
  {#if phoneWarning}<p class="warn" data-key="boost-phone" role="status">{phoneWarning}</p>{/if}
  {#if codeNotice}<p class="warn" data-key="boost-code-notice" role="status">{noRetry(codeNotice)}</p>{/if}
  {#if WALLET && step === 'unresolved' && unresolved.length}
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
    {#if error}<p class="err">{noRetry(error)}</p>{/if}
    <button class="btn primary" data-focusable data-autofocus data-key="ur-later" onclick={() => (step = 'choose')}>Decide later</button>
  {:else if check === 'checking'}
    <p class="muted" aria-busy="true">Checking payment details…</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if check === 'confirm' && offer}
    {#if changed}
      <p data-key="boost-feed">This show’s feed has changed to <b>{offer.host}</b>{#if offer.title}, “{offer.title}”{/if}. Use the new feed for tips?</p>
      <p class="muted small">Its feed decides who is paid. Nothing is paid until you choose an amount.</p>
    {:else}
      <p>Tips need this show’s feed confirmed.</p>
      <p class="muted" data-key="boost-feed">Feed: <b>{offer.host}</b>{#if offer.title}, “{offer.title}”{/if}</p>
      <p class="muted small">If this is the show you mean, its feed decides who is paid. Sofa asks again whenever the feed changes.</p>
    {/if}
    {#if error}<p class="err">{noRetry(error)}</p>{/if}
    <div class="row">
      <button class="btn primary" data-focusable data-autofocus data-key="boost-confirm-feed" disabled={busy} onclick={confirmFeed}>{changed ? 'Use the new feed for tips' : 'Use this feed for tips'}</button>
      <button class="btn" data-focusable data-key="boost-confirm-cancel" onclick={close}>Cancel</button>
    </div>
  {:else if check === 'not-saved'}
    <!-- With a code hidden, the phone may have paid it: never say nothing was paid. -->
    <p data-key="boost-not-saved">{phoneWarning ? 'Couldn’t save the new tip feed.' : 'Couldn’t save that, nothing was paid.'}</p>
    <div class="row">
      <button class="btn primary" data-focusable data-autofocus data-key="boost-recheck" onclick={checkDetails}>{phoneWarning ? 'Check feed again' : 'Try again'}</button>
      <button class="btn" data-focusable onclick={close}>Close</button>
    </div>
  {:else if check === 'untippable'}
    <p>This episode can’t be tipped from here.</p>
    <p class="muted small">{why === 'too-big' ? 'Its feed is too large to check here.' : why === 'not-https' ? 'Its feed isn’t read over https all the way.' : 'Its feed has no single item with both its id and its audio address, or that item’s payment details are given more than once.'}</p>
    {#if error}<p class="err">{noRetry(error)}</p>{/if}
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if check === 'failed'}
    <p data-key="boost-failed">{noRetry('Couldn’t check this episode’s payment details. Try again.')}</p>
    {#if error}<p class="err">{noRetry(error)}</p>{/if}
    <div class="row">
      <button class="btn primary" data-focusable data-autofocus data-key="boost-recheck" onclick={checkDetails}>{phoneWarning ? 'Check feed again' : 'Try again'}</button>
      <button class="btn" data-focusable onclick={close}>Close</button>
    </div>
  {:else if value?.unusable}
    <!-- The episode names who to pay, but none can be: nothing is paid (not even to the show's recipients). -->
    <p>{UNUSABLE_MESSAGE}.</p>
    <p class="muted small">Its own payment details name recipients that can’t be paid as written, so this episode can’t be boosted.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if !value}
    <!-- The confirmed feed's own read has no value block for this episode or the show. -->
    <p data-key="boost-no-tips">This show doesn’t take tips.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if !recipient && !wallet && !WALLET}
    <p>This show can’t be boosted by QR code.</p>
    <p class="muted small">Its recipients can only be paid by keysend, from a wallet, which this version of Sofa Podcasts can’t do yet.</p>
    <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
  {:else if WALLET && !recipient && !wallet}
    <p>This show needs a connected wallet.</p>
    <p class="muted small">Its recipients can only be paid by keysend, which a QR code can't do. Add a wallet in Settings to boost it.</p>
    <div class="row">
      <button class="btn" data-focusable data-autofocus onclick={close}>Close</button>
      <button class="btn primary" data-focusable data-key="boost-add-wallet" onclick={addWallet}>{app.wallet.configured ? 'Open Settings' : 'Add wallet'}</button>
    </div>
  {:else if step === 'choose'}
    <p class="muted">
      {#if recipient}{ZAPS && canZap ? 'Zap' : 'Boost to'} <b>{recipient.name || recipient.address}</b> ({recipient.address}), paid with your phone’s wallet.{:else}Paid from your wallet.{/if}
      {#if WALLET && wallet}From the wallet, it is split between {value.recipients.length} recipient{value.recipients.length === 1 ? '' : 's'} as the show asks.{/if}
    </p>
    <div class="row amounts">
      {#each AMOUNTS as a (a)}
        <button class="btn amount" class:on={amount === a} data-focusable data-autofocus={a === amount ? '' : undefined} disabled={busy} onclick={() => (amount = a)}>{a.toLocaleString('en')}</button>
      {/each}
    </div>
    <div class="row">
      <button class="btn" data-focusable disabled={busy} onclick={editMessage}><Icon name="transcript" />{message ? `“${message.slice(0, 40)}${message.length > 40 ? '…' : ''}”` : 'Add a message'}</button>
      {#if WALLET && wallet && app.nostrPaired && app.nostrApproved}
        <button class="btn" class:on={alsoNostr} data-focusable onclick={() => (alsoNostr = !alsoNostr)}>Also post on Nostr: {alsoNostr ? 'Yes' : 'No'}</button>
      {/if}
    </div>
    {#if WALLET && wallet}{#each recent as r, i (i)}<p class="warn">{recentText(r)}</p>{/each}{/if}
    {#if ZAPS && zapShown && zapNoticeDue}<p class="warn" data-key="zap-public">{zapDisclosure(zapShown)}</p>{/if}
    {#if ZAPS && signing}<p class="muted" data-key="zap-signing">Approve the zap on your phone’s Nostr signer…</p>{/if}
    {#if error}<p class="err">{noRetry(error)}</p>{/if}
    <div class="row">
      <button class="btn" data-focusable onclick={close}>Cancel</button>
      {#if recipient}<button class="btn primary" data-focusable data-key="boost-qr" disabled={busy} onclick={showCode}><Icon name="bolt" />Show QR code for {sats(amount)}</button>{/if}
      {#if WALLET && wallet}<button class="btn" class:primary={!recipient} data-focusable data-key="boost-wallet" disabled={busy} onclick={review}>Pay {sats(amount)} from wallet</button>{/if}
    </div>
  {:else if step === 'qr' && invoice}
    <div class="pay">
      <QrCode text={`lightning:${invoice.invoice}`.toUpperCase()} />
      <div class="side">
        <p data-key="qr-kind">{ZAPS && invoice.zap ? 'Zap' : 'Boost to'} <b>{invoice.recipient}</b>: <b class="amt">{sats(invoice.sats)}</b></p>
        <p class="muted small address">{invoice.address}</p>
        {#if ZAPS && zapNote}<p class="warn small" data-key="zap-fallback">{zapNote}</p>{/if}
        <p class="muted">Scan it with your phone’s wallet and approve it there.</p>
        <p class="muted small">{invoice.verifiable ? 'This screen will say when the recipient confirms it is paid.' : 'Paid on your phone? Thanks!'} The code goes in {clock(left)}.</p>
        <!-- Hiding the code cancels nothing: a phone that scanned it may still pay it. -->
        <button class="btn" data-focusable data-autofocus data-key="boost-qr-done" onclick={() => { hideCode(); codeHidden(HIDDEN); }}>Hide code</button>
      </div>
    </div>
  {:else if step === 'paid'}
    <p>Paid. Thank you for supporting the show.</p>
    <button class="btn primary" data-focusable data-autofocus onclick={close}>Done</button>
  {:else if WALLET && step === 'review' && prepared}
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
  {:else if WALLET && step === 'sending'}
    <p class="muted">Sending through your wallet…</p>
  {:else if WALLET && result}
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
