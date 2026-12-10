<script lang="ts">
  /**
   * The header's account control, top right. Signed out: "Sign in", which pairs the phone's signer
   * (the same as Settings → Nostr → Pair signer: the TV never holds a private key, and signing in
   * posts nothing). Signed in: their picture and name, which opens the account menu. One button
   * either way, so focus stays on it when signing in or out changes what it says.
   */
  import { app } from '../../lib/app.svelte.ts';
  import { accountName } from '../../lib/nostr/account.ts';
  import Avatar from './Avatar.svelte';

  const name = $derived(app.nostrPubkey ? accountName(app.nostrPubkey, app.account) : '');
  function press() {
    app.router.openDialog(app.nostrPubkey ? { kind: 'account', pairing: app.pairing } : { kind: 'pair', pairing: app.pairing });
  }
</script>

<button class="tab account" class:signed-in={!!app.nostrPubkey} data-focusable data-key="account" aria-haspopup={app.nostrPubkey ? 'menu' : 'dialog'} onclick={press}>
  {#if app.nostrPubkey}
    <Avatar picture={app.account?.picture ?? ''} {name} size="3.4rem" />
    <span class="name"><bdi>{name}</bdi></span>
  {:else}Sign in{/if}
</button>

<style>
  /* Like the menu's tabs (round, bold), with the person's picture when signed in. */
  .account { display: inline-flex; align-items: center; gap: 0.6rem; padding: 0.7rem 1.6rem; border-radius: 999px; font-size: 1.6rem; font-weight: 700; color: var(--fg); background: var(--surface-2); }
  .account.signed-in { padding: 0.35rem 1.6rem 0.35rem 0.35rem; gap: 1rem; }
  .name { max-width: 22rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
