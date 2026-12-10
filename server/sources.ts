/**
 * Which directories may be contacted: the owner's switches in Settings → Discovery, kept by this
 * server (in the data folder), not by the page. Every request to a directory asks `allowed` at
 * the moment it is sent, so a lookup that follows a reply, or a refresh behind a saved chart,
 * never goes out after its source is switched off; switching one off also aborts its requests
 * still under way.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DiscoverySource, SourceSwitches } from '../shared/api.ts';

const NAMES: Record<DiscoverySource, string> = { itunes: 'Apple Podcasts', podcastindex: 'Podcast Index' };

/** A request to a directory switched off in Settings. */
export class SourceOff extends Error {
  readonly source: DiscoverySource;
  constructor(source: DiscoverySource) { super(`${NAMES[source]} is switched off in Settings`); this.source = source; }
}

/** The switches couldn't be written to disk: they are as they were. */
export class SwitchesNotSaved extends Error {
  constructor() { super('Couldn’t save that setting'); }
}

/** What Discovery asks before each request. */
export interface SourceGate {
  allowed(source: DiscoverySource): boolean;
  /** Aborted when the source is switched off. */
  signal(source: DiscoverySource): AbortSignal;
}

/** Every source allowed (tests, and the dev server's fallback). */
export const OPEN_GATE: SourceGate = { allowed: () => true, signal: () => new AbortController().signal };

/** Only booleans count: anything else in a saved file or a request is ignored. */
export function cleanSwitches(v: unknown): Partial<SourceSwitches> {
  if (!v || typeof v !== 'object') return {};
  const { apple, lightning } = v as Record<string, unknown>;
  return { ...(typeof apple === 'boolean' ? { apple } : {}), ...(typeof lightning === 'boolean' ? { lightning } : {}) };
}

export class Switches implements SourceGate {
  #file: string | null;
  #hasKey: boolean;
  #state: SourceSwitches;
  #controllers: Record<DiscoverySource, AbortController> = { itunes: new AbortController(), podcastindex: new AbortController() };
  #onError: (e: unknown) => void;
  /** The saved file is there but couldn't be read: both are off until the owner changes one. */
  #unreadable = false;

  /**
   * `file`: where they are kept (null: only in memory). With no file yet, both are on until
   * switched off. A file that is there but can't be read or understood fails closed: both off
   * (an opt-out may be in it), said in Settings, until a change is saved over it.
   */
  constructor(file: string | null, hasKey: boolean, onError: (e: unknown) => void = () => undefined) {
    this.#file = file;
    this.#hasKey = hasKey;
    this.#onError = onError;
    this.#state = { apple: true, lightning: true };
    if (!file) return;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return; // none saved yet
      this.#failClosed(e);
      return;
    }
    try {
      const saved: unknown = JSON.parse(text);
      // Both switches, each true or false, or it isn't understood: never half of it merged into "on".
      const { apple, lightning } = (saved ?? {}) as Record<string, unknown>;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || typeof apple !== 'boolean' || typeof lightning !== 'boolean') throw new Error('not a set of switches');
      this.#state = { apple, lightning };
    } catch (e) { this.#failClosed(e); }
  }

  #failClosed(e: unknown): void {
    this.#state = { apple: false, lightning: false };
    this.#unreadable = true;
    this.#onError(e);
  }

  /** The saved switches couldn't be read at start, and none has been changed since. */
  get unreadable(): boolean { return this.#unreadable; }

  /** The switches as saved (Lightning's is kept even without a key; it only counts with one). */
  get(): SourceSwitches { return { ...this.#state }; }

  allowed(source: DiscoverySource): boolean {
    return source === 'itunes' ? this.#state.apple : this.#hasKey && this.#state.lightning;
  }

  signal(source: DiscoverySource): AbortSignal { return this.#controllers[source].signal; }

  /**
   * Merge a change (only the switches it names) into what is saved, save it (a temporary file,
   * then renamed over the old), and only then use it: stop whatever a source switched off still
   * has under way. If it can't be saved, nothing changes and the error is thrown.
   */
  set(change: Partial<SourceSwitches>): SourceSwitches {
    const next = { ...this.#state, ...cleanSwitches(change) };
    if (this.#file) {
      try {
        mkdirSync(dirname(this.#file), { recursive: true });
        writeFileSync(`${this.#file}.tmp`, JSON.stringify(next));
        renameSync(`${this.#file}.tmp`, this.#file);
      } catch (e) { this.#onError(e); throw new SwitchesNotSaved(); }
      this.#unreadable = false;
    }
    const before = { itunes: this.allowed('itunes'), podcastindex: this.allowed('podcastindex') };
    this.#state = next;
    for (const source of ['itunes', 'podcastindex'] as const) {
      if (before[source] && !this.allowed(source)) {
        this.#controllers[source].abort(new SourceOff(source));
        this.#controllers[source] = new AbortController();
      }
    }
    return this.get();
  }
}
