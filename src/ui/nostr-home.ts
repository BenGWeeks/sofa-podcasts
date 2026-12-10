/** Home's rows from Nostr (read-only), wired to the app: see lib/nostr-home.svelte.ts. */
import { api } from '../lib/api.ts';
import { app } from '../lib/app.svelte.ts';
import { readRelays } from '../lib/comments.svelte.ts';
import { NostrHome } from '../lib/nostr-home.svelte.ts';
import { SocketReader } from '../lib/nostr/comments.ts';
import { comments } from './comments.ts';
import { ownKeyGuard } from './key-guard.ts';

export const nostrHome = new NostrHome({
  reader: new SocketReader(undefined, ownKeyGuard),
  readRelays: () => readRelays(app.config.nostrRelays),
  accountRelays: () => (app.relaysKnown ? [...app.config.nostrRelays] : []),
  pubkey: () => app.nostrPubkey,
  commentsOn: () => comments.enabled,
  canResolve: () => app.config.discovery === 'podcastindex' && app.sources.lightning,
  resolve: (guid, item, signal) => api.episodeByGuid(guid, item, signal),
  publisherOff: (feedUrl) => comments.publisherSaysNo(feedUrl),
});
