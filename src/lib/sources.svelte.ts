/**
 * Where discovery comes from, switched in Settings → Discovery and kept on this TV (in the app's
 * own browser profile). A source switched off is never contacted, by the page or the server.
 * - Apple Podcasts (charts and search): Home's Trending and category rows, and Search while
 *   Lightning shows are off. On unless switched off.
 * - Lightning shows (Podcast Index): Home's row of value-enabled shows, and Search. Only with a
 *   Podcast Index key on the server; then on unless switched off.
 * With both off, Home shows only your own rows, and Search only opens pasted feed addresses.
 */
import type { DiscoverySource } from '../../shared/api.ts';

export const SOURCES_KEY = 'sofa-podcasts:sources';

interface Saved { apple?: boolean; lightning?: boolean }

function read(storage: Storage | null): Saved {
  try {
    const v = JSON.parse(storage?.getItem(SOURCES_KEY) ?? '{}') as unknown;
    if (!v || typeof v !== 'object') return {};
    const { apple, lightning } = v as Record<string, unknown>;
    return { ...(typeof apple === 'boolean' ? { apple } : {}), ...(typeof lightning === 'boolean' ? { lightning } : {}) };
  } catch { return {}; }
}

export class Sources {
  #saved = $state<Saved>({});
  #storage: Storage | null;
  #hasKey: () => boolean;

  /** `hasKey`: the server has a Podcast Index key (it says only that, never the key). */
  constructor(storage: Storage | null, hasKey: () => boolean) {
    this.#storage = storage;
    this.#hasKey = hasKey;
    this.#saved = read(storage);
  }

  get apple(): boolean { return this.#saved.apple ?? true; }
  /** A Podcast Index key is set, so the Lightning switch can be used. */
  get lightningAvailable(): boolean { return this.#hasKey(); }
  get lightning(): boolean { return this.#hasKey() && (this.#saved.lightning ?? true); }
  /** Search uses Podcast Index while the Lightning switch is on, else Apple while it is on, else nothing. */
  get search(): DiscoverySource | null { return this.lightning ? 'podcastindex' : this.apple ? 'itunes' : null; }

  set(change: Saved): void {
    this.#saved = { ...this.#saved, ...change };
    try { this.#storage?.setItem(SOURCES_KEY, JSON.stringify(this.#saved)); } catch { /* only kept until a restart */ }
  }
}
