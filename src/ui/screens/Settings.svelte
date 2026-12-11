<script lang="ts">
  import { nip19 } from 'nostr-tools';
  import { tick } from 'svelte';
  import { focusEl } from '../../lib/nav/focus.ts';
  import { AUTO_STATUS, QR_BOOSTS, WALLET } from '../../../shared/features.ts';
  import { api, walletApi } from '../../lib/api.ts';
  import { app, VERSION } from '../../lib/app.svelte.ts';
  import { parseOpml } from '../../lib/feed/opml.ts';
  import { sats } from '../actions.ts';
  import { comments } from '../comments.ts';
  import Icon from '../parts/Icon.svelte';

  const router = app.router;
  const BUDGETS = [0, 100, 500, 1000, 2100, 5000, 10000, 21000, 50000, 100000];
  const MAXES = [10, 50, 100, 500, 1000, 2100, 5000, 10000];

  let opml = $state<{ folder: string; files: string[] } | null>(null);
  let importing = $state('');

  async function loadOpmlFiles() {
    try { opml = await api.opmlFiles(); } catch { opml = null; }
  }
  void loadOpmlFiles();
  // The server's config, if it didn't load at start: the switches (and the key) only count once it has.
  void app.loadConfig();
  let retrying = $state(false);
  /** Ask the server for its config again, here and now (it may have started since). */
  async function retryConfig(e: MouseEvent) {
    // While asking it stays focusable (never `disabled`: focus would leave it, and the app's focus
    // recovery could put it on an OPML file); a press meanwhile does nothing.
    if (retrying) return;
    const button = e.currentTarget as HTMLElement;
    retrying = true;
    try { await app.loadConfig(); } finally { retrying = false; }
    if (!app.sources.known) return;
    await tick();
    // In: the button goes, so focus goes to the first switch (staying in Discovery), but only if the
    // viewer is still there: focus still on Try again (or on nothing), and no dialog opened meanwhile.
    const active = document.activeElement;
    const waiting = active === button || !active || active === document.body;
    if (waiting && !app.router.dialogs.length) focusEl(document.querySelector<HTMLElement>('[data-key="src-apple"]'));
  }

  async function importText(text: string, label: string) {
    const feeds = parseOpml(text);
    if (!feeds.length) { app.toast(`No podcast feeds found in ${label}`, 'error'); return; }
    importing = `Importing 0 of ${feeds.length}…`;
    const { added, failed } = await app.library.importOpml(feeds, (done, total) => { importing = `Importing ${done} of ${total}…`; });
    importing = '';
    app.toast(`Added ${added} show${added === 1 ? '' : 's'}${failed.length ? `; ${failed.length} couldn't be read` : ''}`, failed.length ? 'error' : 'ok');
  }

  async function importFile(name: string) {
    try { await importText(await api.opmlFile(name), name); } catch (e) { importing = ''; app.toast((e as Error).message, 'error'); }
  }

  function importUrl() {
    router.openDialog({
      kind: 'keyboard', title: 'OPML file address', hint: 'The web address of an OPML export (https://…)', submitLabel: 'Import',
      onSubmit: async (url) => {
        router.closeDialog();
        try { await importText(await api.fetchText(url.trim()), 'that file'); } catch (e) { importing = ''; app.toast((e as Error).message, 'error'); }
      },
    });
  }

  // --- value for value ---

  function step(list: number[], current: number, delta: number): number {
    const i = list.findIndex((v) => v >= current);
    const at = i < 0 ? list.length - 1 : i;
    return list[Math.max(0, Math.min(list.length - 1, at + delta))]!;
  }

  const settings = (update: Parameters<typeof walletApi.settings>[0]) => app.walletCall(() => walletApi.settings(update));
  const setBudget = (delta: number) => settings({ dailyBudgetSats: step(BUDGETS, app.wallet.dailyBudgetSats, delta) });
  const setMax = (delta: number) => settings({ maxPaymentSats: step(MAXES, app.wallet.maxPaymentSats, delta) });
  if (WALLET) void app.refreshWallet();

  async function togglePayments() {
    if (app.wallet.enabled) {
      if (await settings({ enabled: false })) app.toast('Payments from the wallet are off');
      return;
    }
    router.openDialog({
      kind: 'confirm',
      title: 'Switch payments on?',
      body: `Sofa Podcasts may then pay up to ${sats(app.wallet.dailyBudgetSats)} in any 24 hours from your wallet, at most ${sats(app.wallet.maxPaymentSats)} at a time, in tips (network fees not counted). Every boost still asks you first. Give the connection a budget of its own in your wallet app too.`,
      confirmLabel: 'Switch payments on',
      onConfirm: async () => { if (await settings({ enabled: true })) app.toast('Payments are on', 'ok'); },
    });
  }

  function removeWallet() {
    router.openDialog({
      kind: 'confirm', title: 'Remove this wallet?', body: `The TV deletes its connection to the wallet now, and payments from it stop.${QR_BOOSTS ? ' Boosts by QR code still work.' : ''} To be sure, also delete the connection in your wallet app.`, confirmLabel: 'Remove wallet', danger: true,
      onConfirm: async () => {
        if (!(await app.walletCall(walletApi.removeWallet))) return;
        // Removed at once; if its key could not be deleted yet, say so (the server keeps trying).
        if (app.wallet.problem) app.toast(`Wallet removed. ${app.wallet.problem}`, 'error'); else app.toast('Wallet removed');
      },
    });
  }

  // --- Nostr ---

  const npub = $derived(app.nostrPubkey ? nip19.npubEncode(app.nostrPubkey) : '');
  const notAnswering = $derived(app.nostrAccounts.some((a) => a.active && a.notAnswering));

  function approvePosting() {
    router.openDialog({
      kind: 'confirm',
      title: 'Allow posting to Nostr?',
      body: `Posts on Nostr are public and permanent: they cannot really be deleted. Sofa Podcasts only posts when you choose Share${WALLET ? ', add a boost to Nostr,' : ''}${AUTO_STATUS ? ' or switch on “Now listening”' : ''}, and your signer app signs each one.`,
      confirmLabel: 'Allow posting',
      onConfirm: () => { app.nostr.approve(); app.nostrChanged(); app.toast('Posting allowed', 'ok'); },
      pairing: app.pairing,
    });
  }

  function toggleStatus() {
    if (app.nostrShareStatus) {
      app.shareListening(false);
      app.toast('“Now listening” is off');
    } else {
      app.shareListening(true);
      app.toast('“Now listening” is on: it shows while you play, and clears when you stop', 'ok');
    }
  }

  function unpair() {
    router.openDialog({
      kind: 'confirm', title: 'Unpair your signer?', body: 'Sofa Podcasts forgets the pairing and stops posting. You can pair again at any time.', confirmLabel: 'Unpair', danger: true,
      onConfirm: () => { app.unpairNostr(); app.toast('Signer unpaired'); },
      pairing: app.pairing,
    });
  }
</script>

<section class="settings">
  <h1>Settings</h1>

  <div class="group">
    <h2>Library</h2>
    <div class="item">
      <div><h3>Import subscriptions (OPML)</h3>
        <p class="muted small">Export OPML from your old app. Put the file in <code>{opml?.folder ?? '~/.config/sofa-podcasts/import'}</code> on the TV PC, or import it from a web address.</p>
        {#if importing}<p class="small">{importing}</p>{/if}
      </div>
      <div class="row">
        {#each opml?.files ?? [] as name (name)}
          <button class="btn" data-focusable data-key="opml-{name}" onclick={() => importFile(name)} disabled={!!importing}>{name}</button>
        {/each}
        <button class="btn" data-focusable data-key="opml-rescan" onclick={loadOpmlFiles}><Icon name="refresh" />Look again</button>
        <button class="btn" data-focusable data-key="opml-url" onclick={importUrl} disabled={!!importing}>From a web address</button>
      </div>
    </div>
  </div>

  <div class="group">
    <h2>Discovery</h2>
    <div class="item">
      <div><h3>Apple Podcasts (charts and search)</h3>
        <p class="muted small">Trending, News, Comedy and more on Home, and Search while Lightning shows are off.</p>
      </div>
      <button class="btn" class:on={app.sources.apple} data-focusable data-key="src-apple" aria-pressed={app.sources.apple} disabled={!app.sources.known} onclick={() => void app.sources.set('apple', !app.sources.apple)}>{app.sources.apple ? 'On' : 'Off'}</button>
    </div>
    <div class="item">
      <div><h3>Lightning shows (Podcast Index)</h3>
        {#if !app.sources.known}
          <p class="muted small">Shown once the app’s server answers.</p>
        {:else if app.sources.lightningAvailable}
          <p class="muted small">A row of shows whose feeds carry Lightning payment details, so they can be tipped. While this is on, Search uses Podcast Index too.</p>
        {:else}
          <p class="muted small">Add <code>PODCASTINDEX_API_KEY</code> and <code>PODCASTINDEX_API_SECRET</code> to <code>.env</code> on the TV PC, then restart.</p>
        {/if}
      </div>
      {#if !app.sources.known}
        <span class="pill" data-key="src-lightning-waiting">Waiting</span>
      {:else if app.sources.lightningAvailable}
        <button class="btn" class:on={app.sources.lightning} data-focusable data-key="src-lightning" aria-pressed={app.sources.lightning} onclick={() => void app.sources.set('lightning', !app.sources.lightning)}>{app.sources.lightning ? 'On' : 'Off'}</button>
      {:else}
        <span class="pill needs" data-key="src-lightning-needs">Needs a Podcast Index key</span>
      {/if}
    </div>
    {#if !app.sources.known}
      <div class="item">
        <p class="muted small" data-key="src-unknown">The app’s server hasn’t answered yet, so no source is contacted. These switch once it does.</p>
        <button class="btn" data-focusable data-key="src-retry" aria-disabled={retrying} onclick={retryConfig}>{retrying ? 'Asking…' : 'Try again'}</button>
      </div>
    {/if}
    {#if app.sources.unreadable}<p class="muted small note" data-key="src-unreadable">Couldn’t read saved sources; both are off until you change them.</p>{/if}
    {#if app.sources.failed}<p class="muted small note" data-key="src-failed">Couldn’t save that setting. Nothing changed.</p>{/if}
    {#if app.sources.known && !app.sources.apple && !app.sources.lightning}<p class="muted small note">Both off: Home shows only your own shows, and Search only opens a pasted feed address. Neither source is contacted.</p>{/if}
  </div>

  {#if WALLET}
  <div class="group">
    <h2>Value for value <span class="pill">Lightning</span></h2>
    {#if QR_BOOSTS}
    <div class="item">
      <div><h3>Boost by QR code</h3><p class="muted small">Boosts are paid with your phone’s wallet: scan the code on the TV and approve it there. Nothing on the TV can spend.</p></div>
    </div>
    {/if}
    <div class="item">
      <div><h3>Wallet <span class="muted">(optional)</span></h3>
        <p class="muted small">
          {#if app.wallet.problem}{app.wallet.problem}
          {:else if app.wallet.configured}Added: {app.wallet.walletLabel}. Its key is kept {app.wallet.keptIn === 'keyring' ? 'in the desktop keyring' : 'in a file only this account can read'}.
          {:else}For shows that need a wallet (keysend), and boosts with one press. Added from your phone with Nostr Wallet Connect.{/if}
        </p>
      </div>
      <!-- Add and Remove share a key, so the focus stays put when one becomes the other. -->
      <div class="row">
        {#if app.wallet.configured}
          <button class="btn danger" data-focusable data-key="w-wallet" onclick={removeWallet}>Remove wallet</button>
        {:else}
          <button class="btn" data-focusable data-key="w-wallet" onclick={() => router.openDialog({ kind: 'add-wallet' })}>Add wallet</button>
        {/if}
      </div>
    </div>
    {#if app.wallet.configured}
    <div class="item">
      <div><h3>Payments from the wallet</h3><p class="muted small">Off until you switch them on. Boosts always ask first.</p></div>
      <button class="btn" class:on={app.wallet.enabled} data-focusable data-key="w-enabled" onclick={togglePayments}>{app.wallet.enabled ? 'On' : 'Off'}</button>
    </div>
    <div class="item">
      <div><h3>Daily budget</h3><p class="muted small">Tips, not counting network fees. Paid in the last 24 hours: {sats(app.wallet.spentSats)}. Nothing more is paid until it falls below this.</p></div>
      <div class="row stepper">
        <button class="btn" data-focusable data-key="b-down" onclick={() => setBudget(-1)} aria-label="Lower">−</button>
        <span class="value">{sats(app.wallet.dailyBudgetSats)}</span>
        <button class="btn" data-focusable data-key="b-up" onclick={() => setBudget(1)} aria-label="Raise">+</button>
      </div>
    </div>
    <div class="item">
      <div><h3>Largest payment</h3><p class="muted small">Tips, not counting network fees. No single boost is bigger than this.</p></div>
      <div class="row stepper">
        <button class="btn" data-focusable data-key="m-down" onclick={() => setMax(-1)} aria-label="Lower">−</button>
        <span class="value">{sats(app.wallet.maxPaymentSats)}</span>
        <button class="btn" data-focusable data-key="m-up" onclick={() => setMax(1)} aria-label="Raise">+</button>
      </div>
    </div>
    {/if}
  </div>
  {/if}

  <div class="group">
    <h2>Nostr</h2>
    <div class="item">
      <div><h3>Signer</h3>
        <p class="muted small">{app.nostrPaired ? `Paired as ${npub.slice(0, 16)}…${npub.slice(-6)}` : 'Pair your phone’s signer app (such as Amber). Your key stays on the phone.'}</p>
        {#if notAnswering}<p class="small away" data-key="n-not-answering">Phone not answering. If you removed Sofa from your signer, pair again.</p>{/if}
      </div>
      <div class="row">
        {#if app.nostrPaired}
          {#if notAnswering}<button class="btn" data-focusable data-key="n-pair-again" onclick={() => router.openDialog({ kind: 'pair', pairing: app.pairing, again: app.nostrPubkey ?? undefined })}>Pair again</button>{/if}
          <button class="btn danger" data-focusable data-key="n-unpair" onclick={unpair}>Unpair</button>
        {:else}
          <button class="btn primary" data-focusable data-key="n-pair" onclick={() => router.openDialog({ kind: 'pair', pairing: app.pairing })}>Pair signer</button>
        {/if}
      </div>
    </div>
    {#if app.nostrPaired}
      <div class="item">
        <div><h3>Posting</h3><p class="muted small">{app.nostrApproved ? 'Allowed. Each post is still signed on your phone.' : 'Not allowed yet. Nothing is posted until you allow it.'}</p></div>
        {#if !app.nostrApproved}<button class="btn" data-focusable data-key="n-approve" onclick={approvePosting}>Allow posting</button>{/if}
      </div>
      {#if AUTO_STATUS}<div class="item">
        <div><h3>Now listening</h3><p class="muted small">Show what you're playing as your Nostr status (NIP-38). It expires by itself and clears when you stop.</p></div>
        <button class="btn" class:on={app.nostrShareStatus} data-focusable data-key="n-status" disabled={!app.nostrApproved} onclick={toggleStatus}>{app.nostrShareStatus ? 'On' : 'Off'}</button>
      </div>{/if}
    {/if}
    <div class="item">
      <div><h3>Show comments from Nostr</h3><p class="muted small">Comments and boosts people posted about an episode, in its details. Read only: nothing is posted, and the relays are asked about the episode only, never about you. Shows added by address are off until turned on on their page.</p></div>
      <button class="btn" class:on={comments.enabled} data-focusable data-key="n-comments" aria-pressed={comments.enabled} onclick={() => { const on = !comments.enabled; if (!comments.setEnabled(on)) app.toast(on ? 'Couldn’t save that setting' : 'Couldn’t save that setting; comments will be back on after a restart', 'error'); }}>{comments.enabled ? 'On' : 'Off'}</button>
    </div>
  </div>

  <div class="group">
    <h2>About</h2>
    <div class="item about">
      <div class="app">
        <img class="mark" src="/icon.svg" alt="" />
        <div><h3>Sofa Podcasts {VERSION}</h3>
          <p class="muted small">Search via {app.sources.search === 'podcastindex' ? 'Podcast Index' : app.sources.search === 'itunes' ? 'Apple Podcasts' : 'nothing (both sources are off)'}{app.sources.lightningAvailable ? '' : ' (add a Podcast Index key for Lightning shows)'}{app.serverOk ? '' : ' · the local server is not answering'}</p>
          <p class="muted small">Open standards: RSS, OPML and Podcasting 2.0. MIT licence.</p>
        </div>
      </div>
      <div class="maker"><span class="muted small">by</span><img src="/brand/knowall.png" alt="KnowAll AI" /></div>
    </div>
  </div>
</section>

<style>
  .settings { max-width: 110rem; display: grid; gap: 1rem; padding-bottom: 4rem; }
  .group { margin-top: 2.6rem; display: grid; gap: 1rem; }
  .group h2 { display: flex; gap: 1.2rem; align-items: center; margin-bottom: 0.4rem; }
  .item { display: flex; justify-content: space-between; align-items: center; gap: 3rem; padding: 1.4rem 2rem; border-radius: var(--radius); background: var(--surface); }
  .item:focus-within { background: var(--surface-2); }
  .item:focus-within .btn:not(:focus) { background: var(--surface-3); }
  .item h3 { font-size: 1.9rem; margin-bottom: 0.3rem; }
  .item > div:first-child { min-width: 0; flex: 1; }
  .item > .row { flex: none; justify-content: flex-end; max-width: 60%; }
  code { font-size: var(--text-min); color: var(--fg); }
  .stepper .btn { width: 4.4rem; padding: 0; justify-content: center; font-size: 2.4rem; font-weight: 800; }
  .stepper .value { min-width: 13rem; text-align: center; font-weight: 650; font-variant-numeric: tabular-nums; }
  .btn:disabled { opacity: 0.4; }
  .needs { flex: none; color: var(--muted); }
  .away { color: var(--danger); margin-top: 0.3rem; }
  .note { padding: 0 2rem; }
  .about { padding: 2rem 2.4rem; }
  .app { display: flex; gap: 2rem; align-items: center; }
  .mark { width: 7rem; height: 7rem; flex: none; }
  .app h3 { margin-bottom: 0.4rem; }
  .maker { display: grid; justify-items: center; gap: 0.4rem; flex: none; }
  .maker img { width: 11rem; height: auto; }
</style>
