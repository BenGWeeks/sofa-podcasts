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
// so it holds for every copy of its episodes (a kept one too) until a later read says otherwise.
// And whether it could be read whole: one too big can't have its comments checked (a no may be
// in the part not read), until a later read is read whole.
app.library.onRead = (parsed) => {
  comments.notePublisher(parsed.show.key, parsed.show.commentsOff === true);
  comments.noteUnchecked(parsed.show.key, parsed.oversized === true);
};
app.library.onTooBig = (feedUrl) => comments.noteUnchecked(feedUrl, true);
