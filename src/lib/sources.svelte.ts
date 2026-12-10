/**
 * Where discovery comes from, switched in Settings → Discovery. The local server keeps them
 * (PUT /api/sources) and refuses, and never itself sends, a request to a source switched off,
 * whichever tab asks; this page keeps a copy only to draw Home before the server answers.
 * - Apple Podcasts (charts and search): Home's Trending and category rows, and Search while
 *   Lightning shows are off. On unless switched off.
 * - Lightning shows (Podcast Index): Home's row of value-enabled shows, and Search. Only with a
 *   Podcast Index key on the server; then on unless switched off.
 * With both off, Home shows only your own rows, and Search only opens pasted feed addresses.
 */
import type { DiscoverySource, SourceSwitches } from '../../shared/api.ts';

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
  #save: (switches: SourceSwitches) => Promise<SourceSwitches>;
  /** The last change didn't reach the server: what it keeps still holds. */
  failed = $state(false);

  /**
   * `hasKey`: the server has a Podcast Index key (it says only that, never the key).
   * `save`: hands the switches to the server, which answers with what it now keeps.
   */
  constructor(storage: Storage | null, hasKey: () => boolean, save: (switches: SourceSwitches) => Promise<SourceSwitches> = async (s) => s) {
    this.#storage = storage;
    this.#hasKey = hasKey;
    this.#save = save;
    this.#saved = read(storage);
  }

  /** What the server keeps: it wins over this page's copy. */
  fromServer(switches: Saved | undefined): void {
    if (!switches) return;
    this.#keep({ apple: switches.apple ?? true, lightning: switches.lightning ?? true });
  }

  #keep(saved: Saved): void {
    this.#saved = saved;
    try { this.#storage?.setItem(SOURCES_KEY, JSON.stringify(saved)); } catch { /* the server has them anyway */ }
  }

  get apple(): boolean { return this.#saved.apple ?? true; }
  /** A Podcast Index key is set, so the Lightning switch can be used. */
  get lightningAvailable(): boolean { return this.#hasKey(); }
  get lightning(): boolean { return this.#hasKey() && (this.#saved.lightning ?? true); }
  /** Search uses Podcast Index while the Lightning switch is on, else Apple while it is on, else nothing. */
  get search(): DiscoverySource | null { return this.lightning ? 'podcastindex' : this.apple ? 'itunes' : null; }

  /** Switch: shown at once, then as the server keeps it (if it can't be reached, back as it was). */
  async set(change: Saved): Promise<void> {
    const before = this.#saved;
    this.#keep({ ...before, ...change });
    try {
      this.fromServer(await this.#save({ apple: this.apple, lightning: this.#saved.lightning ?? true }));
      this.failed = false;
    } catch {
      this.#keep(before);
      this.failed = true;
    }
  }
}
