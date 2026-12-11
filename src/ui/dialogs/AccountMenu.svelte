<script lang="ts">
  /**
   * The account menu, dropped down from the header's account button. Every account paired on this
   * TV (up to four), each a row: its picture and name, the signed-in one marked "Signed in", one
   * whose phone stopped answering marked so (with Pair again). OK on another account signs in as
   * it at once (no phone needed); Sign out, to its right, asks first and forgets that account
   * only. Then Add account, and Nostr settings. Up and Down move between rows, Left and Right
   * along one; Back closes it, and focus goes back to the account button.
   */
  import { tick } from 'svelte';
  import { app, type PairedAccount } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { accountName, shortNpub } from '../../lib/nostr/account.ts';
  import { MAX_PAIRED } from '../../lib/nostr/client.ts';
  import { focusEl } from '../../lib/nav/focus.ts';
  import Avatar from '../parts/Avatar.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'account' }> } = $props();
  const router = app.router;
  const accounts = $derived(app.nostrAccounts);
  const full = $derived(accounts.length >= MAX_PAIRED);
  /** Add account was chosen with four paired: said here, and focus put on a Sign out. */
  let fullNote = $state(false);
  const nameOf = (a: PairedAccount) => accountName(a.pubkey, a.profile);

  function settings() {
    const key = app.nostrPaired ? 'n-unpair' : 'n-pair';
    router.closeDialog(() => {
      // Already there: just go to its Nostr part.
      if (router.stack.length === 1 && router.tab === 'settings') { focusEl(document.querySelector<HTMLElement>(`[data-key="${key}"]`)); return; }
      router.tabTo({ name: 'settings' });
      router.restoreKey = key;
    });
  }

  /** Signs in as another account at once. The change is this menu's: it closes itself (one Back). */
  async function use(a: PairedAccount) {
    if (a.active) { router.closeDialog(); return; }
    // Opened for one account, and another window has changed it since: acts for nobody (App closes it).
    if (!app.stillSignedIn(dialog.pairing)) return;
    app.acting = dialog;
    try {
      app.switchAccount(a.pubkey);
      await tick(); // App's pairing effect has run, knowing this
    } finally {
      app.acting = null;
    }
    router.closeDialog();
    app.toast(`Signed in as ${nameOf(a)}`, 'ok');
  }

  function signOut(a: PairedAccount) {
    const name = nameOf(a), next = accounts.find((o) => !o.active);
    const only = a.active && !next;
    // The menu closes first: whatever is chosen next, focus goes back to the account button.
    router.closeDialog(() => router.openDialog({
      kind: 'confirm', title: `Sign out of ${name}?`, confirmLabel: 'Sign out', danger: true,
      body: a.active && next
        ? `Sofa Podcasts forgets this account’s pairing and switches to ${nameOf(next)}. Nothing is deleted; you can pair it again at any time.`
        : 'Sofa Podcasts forgets this account’s pairing. Nothing is deleted; you can pair it again at any time.',
      onConfirm: () => { app.signOutOf(a.pubkey); app.toast(only ? 'Signed out' : `Signed out of ${name}`); },
      // For the account signed in when this menu opened: if that changes, the question goes (App).
      pairing: dialog.pairing,
    }));
  }

  function pairAgain(a: PairedAccount) {
    router.closeDialog(() => router.openDialog({ kind: 'pair', pairing: dialog.pairing, again: a.pubkey }));
  }

  async function add() {
    if (full) {
      fullNote = true;
      await tick();
      // Offered instead: sign out of one (the least recently used, the likeliest to go). Never one evicted for you.
      focusEl(document.querySelector<HTMLElement>(`[data-key="account-sign-out-${accounts.at(-1)!.pubkey}"]`));
      return;
    }
    router.closeDialog(() => router.openDialog({ kind: 'pair', pairing: dialog.pairing, add: true }));
  }
</script>

<div class="layer">
  <div class="menu" data-focus-scope role="dialog" aria-modal="true" aria-label="Your account">
    <div class="accounts" role="menu" aria-label="Accounts on this TV">
      {#each accounts as a (a.pubkey)}
        {@const name = nameOf(a)}
        <div class="account">
          <button class="btn use" role="menuitemradio" aria-checked={a.active} data-focusable data-autofocus={a.active ? '' : undefined} data-key={`account-use-${a.pubkey}`} onclick={() => use(a)}>
            <Avatar picture={a.profile?.picture ?? ''} {name} size="5rem" />
            <span class="names">
              <span class="name"><bdi>{name}</bdi></span>
              <span class="tags">
                {#if a.active}<span class="pill" data-tag="signed-in">✓ Signed in</span>{/if}
                {#if a.notAnswering}<span class="pill away" data-tag="not-answering">Phone not answering</span>{/if}
                {#if a.profile?.name}<span class="muted small">{shortNpub(a.pubkey)}</span>{/if}
              </span>
            </span>
          </button>
          {#if a.notAnswering}<button class="btn side" data-focusable data-key={`account-pair-again-${a.pubkey}`} onclick={() => pairAgain(a)}>Pair again</button>{/if}
          <button class="btn side danger" data-focusable data-key={`account-sign-out-${a.pubkey}`} aria-label={`Sign out of ${name}`} onclick={() => signOut(a)}>Sign out</button>
        </div>
      {/each}
    </div>
    {#if fullNote}<p class="muted small" role="status" data-key="account-full">Up to {MAX_PAIRED} accounts. Sign out of one to add another.</p>{/if}
    <div class="items" role="menu">
      <button class="btn item" role="menuitem" data-focusable data-key="account-add" onclick={add}>Add account</button>
      <button class="btn item" role="menuitem" data-focusable data-key="account-settings" onclick={settings}>Nostr settings</button>
    </div>
  </div>
</div>

<style>
  /* Over the page, but the page stays in sight: it is a menu, not a screen. */
  .layer { position: fixed; inset: 0; z-index: 30; background: rgba(6, 8, 10, 0.5); }
  .menu { position: absolute; top: 7.4rem; right: 4rem; width: 58rem; max-height: calc(100vh - 11rem); overflow: auto; display: grid; gap: 1.8rem; padding: 2.2rem; border-radius: 2rem; background: var(--surface); box-shadow: 0 2rem 6rem rgba(0, 0, 0, 0.6); }
  .accounts { display: grid; gap: 0.8rem; }
  .account { display: flex; align-items: center; gap: 0.8rem; min-width: 0; }
  .use { flex: 1; min-width: 0; justify-content: flex-start; gap: 1.4rem; padding: 0.8rem 1.4rem 0.8rem 0.8rem; text-align: left; }
  .names { min-width: 0; display: grid; gap: 0.3rem; }
  .name { font-size: 2rem; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tags { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
  .pill { font-weight: 700; color: var(--fg); }
  .pill.away { color: var(--danger); }
  .use:focus .pill { background: var(--ink); }
  .side { flex: none; }
  .items { display: grid; gap: 0.8rem; }
  .item { width: 100%; justify-content: flex-start; }
</style>
