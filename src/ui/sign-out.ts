// "Sign out of <name>?": asked the same way from the account menu and from Settings → Nostr.
import { app, type PairedAccount } from '../lib/app.svelte.ts';
import type { Dialog, Pairing } from '../lib/nav/router.svelte.ts';
import { accountName } from '../lib/nostr/account.ts';

/**
 * The question before signing out of `a`: which account goes and, if it is the signed-in one with
 * others paired, which is signed in instead (the most recently used). Confirmed, it goes, and the
 * toast says which. `pairing`: the account signed in when it was asked (App closes the question
 * if that changes before it is answered).
 */
export function signOutQuestion(a: PairedAccount, pairing: Pairing): Extract<Dialog, { kind: 'confirm' }> {
  const nameOf = (o: PairedAccount) => accountName(o.pubkey, o.profile);
  const name = nameOf(a), next = app.nostrAccounts.find((o) => !o.active && o.pubkey !== a.pubkey);
  const only = a.active && !next;
  return {
    kind: 'confirm', title: `Sign out of ${name}?`, confirmLabel: 'Sign out', danger: true,
    body: a.active && next
      ? `Sofa Podcasts forgets this account’s pairing and switches to ${nameOf(next)}. Nothing is deleted; you can pair it again at any time.`
      : 'Sofa Podcasts forgets this account’s pairing. Nothing is deleted; you can pair it again at any time.',
    onConfirm: () => { app.signOutOf(a.pubkey); app.toast(only ? 'Signed out' : `Signed out of ${name}`); },
    pairing,
  };
}
