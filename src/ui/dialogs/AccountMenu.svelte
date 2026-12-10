<script lang="ts">
  /**
   * The account menu, dropped down from the header's account button. Who is signed in (picture,
   * name, short npub: shown, not focusable), then Nostr settings and Sign out. Up and Down move
   * between them; Back closes it, and focus goes back to the account button.
   */
  import { app } from '../../lib/app.svelte.ts';
  import type { Dialog } from '../../lib/nav/router.svelte.ts';
  import { accountName, shortNpub } from '../../lib/nostr/account.ts';
  import { focusEl } from '../../lib/nav/focus.ts';
  import Avatar from '../parts/Avatar.svelte';

  let { dialog }: { dialog: Extract<Dialog, { kind: 'account' }> } = $props();
  const router = app.router;
  const pubkey = $derived(app.nostrPubkey ?? '');
  const name = $derived(pubkey ? accountName(pubkey, app.account) : '');

  function settings() {
    const key = app.nostrPaired ? 'n-unpair' : 'n-pair';
    router.closeDialog(() => {
      // Already there: just go to its Nostr part.
      if (router.stack.length === 1 && router.tab === 'settings') { focusEl(document.querySelector<HTMLElement>(`[data-key="${key}"]`)); return; }
      router.tabTo({ name: 'settings' });
      router.restoreKey = key;
    });
  }

  function signOut() {
    // The menu closes first: whatever is chosen next, focus goes back to the account button.
    router.closeDialog(() => router.openDialog({
      kind: 'confirm', title: 'Sign out?', confirmLabel: 'Sign out', danger: true,
      body: 'Sofa Podcasts forgets your signer and stops posting. Nothing is deleted; you can sign in again at any time.',
      onConfirm: () => { app.unpairNostr(); app.toast('Signed out'); },
      // For the account this menu was opened for: if that changes, the question goes (App).
      pairing: dialog.pairing,
    }));
  }
</script>

<div class="layer">
  <div class="menu" data-focus-scope role="dialog" aria-modal="true" aria-label="Your account">
    <div class="who">
      <Avatar picture={app.account?.picture ?? ''} {name} size="6rem" />
      <div class="names">
        <p class="name"><bdi>{name}</bdi></p>
        {#if pubkey && app.account?.name}<p class="muted small">{shortNpub(pubkey)}</p>{/if}
      </div>
    </div>
    <div class="items" role="menu">
      <button class="btn item" role="menuitem" data-focusable data-autofocus data-key="account-settings" onclick={settings}>Nostr settings</button>
      <button class="btn item danger" role="menuitem" data-focusable data-key="account-sign-out" onclick={signOut}>Sign out</button>
    </div>
  </div>
</div>

<style>
  /* Over the page, but the page stays in sight: it is a menu, not a screen. */
  .layer { position: fixed; inset: 0; z-index: 30; background: rgba(6, 8, 10, 0.5); }
  .menu { position: absolute; top: 7.4rem; right: 4rem; width: 36rem; display: grid; gap: 1.8rem; padding: 2.2rem; border-radius: 2rem; background: var(--surface); box-shadow: 0 2rem 6rem rgba(0, 0, 0, 0.6); }
  .who { display: flex; align-items: center; gap: 1.4rem; min-width: 0; }
  .names { min-width: 0; display: grid; gap: 0.3rem; }
  .name { font-size: 2rem; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .items { display: grid; gap: 0.8rem; }
  .item { width: 100%; justify-content: flex-start; }
</style>
