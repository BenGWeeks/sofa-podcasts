/**
 * Where discovery comes from, switched in Settings → Discovery and kept on this TV (in the app's
 * own browser profile):
 * - Apple charts: Home's Trending and category rows from Apple. On unless switched off.
 * - Lightning shows (Podcast Index): Home's row of value-enabled shows, and search through
 *   Podcast Index. Only with a Podcast Index key on the server; then on unless switched off.
 * With both off, Home shows only your own rows, and search uses Apple.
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
  /** Search uses Podcast Index while the Lightning switch is on, otherwise Apple. */
  get search(): DiscoverySource { return this.lightning ? 'podcastindex' : 'itunes'; }

  set(change: Saved): void {
    this.#saved = { ...this.#saved, ...change };
    try { this.#storage?.setItem(SOURCES_KEY, JSON.stringify(this.#saved)); } catch { /* only kept until a restart */ }
  }
}
