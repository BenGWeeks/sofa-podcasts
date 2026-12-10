/** The app's one comments store: read-only, from the app's relays, with its own relay pool. */
import { app } from '../lib/app.svelte.ts';
import { Comments } from '../lib/comments.svelte.ts';
import { PoolReader } from '../lib/nostr/comments.ts';

export const comments = new Comments({ storage: globalThis.localStorage ?? null, relays: () => app.config.nostrRelays, reader: new PoolReader() });
