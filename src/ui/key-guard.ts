/**
 * The app's guard on its Nostr readers (comments, Home's rows): the signed-in key (as saved now,
 * and as this window knows it) goes only to the configured relays. See lib/nostr/key-guard.ts.
 */
import { app } from '../lib/app.svelte.ts';
import { keyGuard, storedUserPubkey } from '../lib/nostr/key-guard.ts';
import { NOSTR_KEY } from '../lib/nostr/index.ts';

export const ownKeyGuard = keyGuard({
  configured: () => (app.relaysKnown ? app.config.nostrRelays : []),
  keys: () => [storedUserPubkey(globalThis.localStorage, NOSTR_KEY), app.nostrPubkey, app.nostr.session?.userPubkey],
});
