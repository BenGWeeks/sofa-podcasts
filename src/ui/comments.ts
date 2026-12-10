/** The app's one comments store: read-only, from the app's relays, each lookup with its own connections. */
import { app } from '../lib/app.svelte.ts';
import { Comments } from '../lib/comments.svelte.ts';
import { SocketReader } from '../lib/nostr/comments.ts';

export const comments = new Comments({
  storage: globalThis.localStorage ?? null,
  relays: () => app.config.nostrRelays,
  reader: new SocketReader(),
  // Another tab switched something off: stop here too, at once.
  watchStorage: (changed) => globalThis.addEventListener?.('storage', (e) => changed((e as StorageEvent).key)),
});

// Every read of a feed says whether its publisher wants comments for the whole show: remembered,
// so it holds for every copy of its episodes (a kept one too) until a later read says otherwise.
app.library.onRead = (parsed) => comments.notePublisher(parsed.show.key, parsed.show.commentsOff === true);
