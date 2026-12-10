/**
 * Where discovery comes from, switched in Settings → Discovery. The local server keeps them
 * (PATCH /api/sources, one switch at a time, merged into what it keeps) and refuses, and never
 * itself sends, a request to a source switched off, whichever tab asks. This page holds only
 * what the server last said, and asks for nothing from a source until it has said.
 * - Apple Podcasts (charts and search): Home's Trending and category rows, and Search while
 *   Lightning shows are off. On unless switched off.
 * - Lightning shows (Podcast Index): Home's row of value-enabled shows, and Search. Only with a
 *   Podcast Index key on the server; then on unless switched off.
 * With both off, Home shows only your own rows, and Search only opens pasted feed addresses.
 */
import type { DiscoverySource, SourceSwitches } from '../../shared/api.ts';

/** Where test versions of this page kept the switches: removed (the server keeps them now). */
export const SOURCES_KEY = 'sofa-podcasts:sources';

type Switch = keyof SourceSwitches;

export class Sources {
  /** As shown: the server's, with this page's own changes still on their way. */
  #shown = $state<SourceSwitches>({ apple: true, lightning: true });
  /** As the server last said. */
  #server: SourceSwitches = { apple: true, lightning: true };
  /** Each switch's changes from this page not yet answered. */
  #pending: Record<Switch, number> = { apple: 0, lightning: 0 };
  /** Changes go to the server one at a time, in order: the next waits for the last one's answer. */
  #queue: Promise<void> = Promise.resolve();
  #hasKey: () => boolean;
  #save: (change: Partial<SourceSwitches>) => Promise<SourceSwitches>;
  /**
   * The server's config has been loaded (its switches and whether it has a key): until then no
   * source is asked for anything, and nothing can be switched. Only the config sets this, never
   * the answer to a change.
   */
  known = $state(false);
  /** The server couldn't read the saved switches at start: both off until the owner changes one. */
  unreadable = $state(false);
  #answered: () => void = () => undefined;
  /** Done when the server has said (or isn't answering: then nothing is known). */
  ready = new Promise<void>((done) => { this.#answered = done; });
  /** The last change couldn't be saved: the switch is as it was. */
  failed = $state(false);

  /**
   * `hasKey`: the server has a Podcast Index key (it says only that, never the key).
   * `save`: hands one changed switch to the server, which answers with all of them as it keeps them.
   */
  constructor(storage: Storage | null, hasKey: () => boolean, save: (change: Partial<SourceSwitches>) => Promise<SourceSwitches> = async (c) => ({ ...this.#server, ...c })) {
    try { storage?.removeItem(SOURCES_KEY); } catch { /* nothing kept there to remove */ }
    this.#hasKey = hasKey;
    this.#save = save;
  }

  /** The switches from the server's config: from now on they are known. */
  fromServer(switches: Partial<SourceSwitches> | undefined, unreadable = false): void {
    if (!switches) return;
    this.#apply(switches);
    this.unreadable = unreadable;
    this.known = true;
    this.#answered();
  }

  /** What the server keeps (its config, or its answer to a change). A switch with a change of ours still on its way keeps showing that. */
  #apply(switches: Partial<SourceSwitches>): void {
    this.#server = { apple: switches.apple ?? true, lightning: switches.lightning ?? true };
    this.#shown = {
      apple: this.#pending.apple ? this.#shown.apple : this.#server.apple,
      lightning: this.#pending.lightning ? this.#shown.lightning : this.#server.lightning,
    };
  }

  /** The server didn't answer at start: nothing is asked of any source (it couldn't be anyway). */
  serverDown(): void { this.#answered(); }

  get apple(): boolean { return this.known && this.#shown.apple; }
  /** A Podcast Index key is set, so the Lightning switch can be used. */
  get lightningAvailable(): boolean { return this.#hasKey(); }
  get lightning(): boolean { return this.known && this.#hasKey() && this.#shown.lightning; }
  /** Search uses Podcast Index while the Lightning switch is on, else Apple while it is on, else nothing. */
  get search(): DiscoverySource | null { return this.lightning ? 'podcastindex' : this.apple ? 'itunes' : null; }

  /**
   * Switch one: shown at once, then sent alone (never the other switch), after any change still
   * on its way (one at a time, so the server keeps them in the order pressed). Each answer is
   * shown as the server keeps it, a refusal (500) too: its answer carries what it still keeps.
   */
  set(name: Switch, on: boolean): Promise<void> {
    if (!this.known) return Promise.resolve(); // not before the config is in (Settings asks for it)
    this.#pending[name]++;
    this.#shown = { ...this.#shown, [name]: on };
    const job = this.#queue.then(async () => {
      try {
        const kept = await this.#save({ [name]: on });
        this.#pending[name]--;
        this.#apply(kept);
        this.unreadable = false; // saved over
        this.failed = false;
      } catch (e) {
        this.#pending[name]--;
        this.#apply((e as { switches?: SourceSwitches }).switches ?? this.#server);
        this.failed = true;
      }
    });
    this.#queue = job;
    return job;
  }
}
