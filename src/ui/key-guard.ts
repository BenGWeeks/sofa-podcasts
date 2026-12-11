/**
 * The app's guard on its Nostr readers (comments, Home's rows): every paired account's key (as
 * saved now, and as this window knows it) goes only to the configured relays. See lib/nostr/key-guard.ts.
 */
import { app } from '../lib/app.svelte.ts';
import { keyGuard, storedUserPubkeys } from '../lib/nostr/key-guard.ts';
import { NOSTR_KEY } from '../lib/nostr/index.ts';

export const ownKeyGuard = keyGuard({
  configured: () => (app.relaysKnown ? app.config.nostrRelays : []),
  // Every account paired, not just the one signed in: none of their keys goes elsewhere.
  keys: () => [...storedUserPubkeys(globalThis.localStorage, NOSTR_KEY), app.nostrPubkey, app.nostr.session?.userPubkey, ...app.nostr.others.map((a) => a.session.userPubkey)],
});
