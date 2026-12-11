/** The app's one comments store: read-only, from the app's relays, each lookup with its own connections. */
import { app } from '../lib/app.svelte.ts';
import { Comments } from '../lib/comments.svelte.ts';
import { SocketReader } from '../lib/nostr/comments.ts';
import { accountName } from '../lib/nostr/account.ts';
import { ownKeyGuard } from './key-guard.ts';

export const comments = new Comments({
  storage: globalThis.localStorage ?? null,
  relays: () => app.config.nostrRelays,
  reader: new SocketReader(undefined, ownKeyGuard),
  own: () => (app.nostrPubkey ? { pubkey: app.nostrPubkey, author: { name: accountName(app.nostrPubkey, app.account), picture: app.account?.picture ?? '' } } : null),
  // Another tab switched something off: stop here too, at once.
  watchStorage: (changed) => globalThis.addEventListener?.('storage', (e) => changed((e as StorageEvent).key)),
});

// Every read of a feed says whether its publisher wants comments for the whole show: remembered,
// so it holds for every copy of its episodes (a kept one too) until a later read of the whole feed
// says otherwise. And whether it could be read whole (unchecked if not). See Comments.noteRead.
app.library.onRead = (parsed) => comments.noteRead(parsed);
// Too big to read even in part (the server's size limit included): nothing of it was read.
app.library.onTooBig = (feedUrl) => comments.noteUnchecked(feedUrl, { show: true, read: [] });
