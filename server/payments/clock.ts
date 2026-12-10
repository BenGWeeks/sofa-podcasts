/**
 * The payment clock: the time the daily budget is counted in. Changing the PC's clock must not
 * free up the budget, so within one boot of the PC it is driven by the time since boot, which no
 * clock setting moves, not by the wall clock; restarting the server doesn't change that. After
 * the PC restarts it takes the wall clock again, but never goes back before the last time it saw.
 */
import { readFileSync } from 'node:fs';

export interface ClockMark {
  /** The boot it was taken in (/proc/sys/kernel/random/boot_id). */
  boot: string;
  /** Seconds since boot, then. */
  uptime: number;
  /** The payment clock's time, then (ms). */
  at: number;
}

export interface ClockSources {
  wall: () => number;
  /** Seconds since the PC started. */
  uptime: () => number;
  boot: () => string;
}

const started = performance.now();
export const systemClock: ClockSources = {
  wall: Date.now,
  uptime: () => {
    try { return Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]); } catch { return (performance.now() - started) / 1000; }
  },
  boot: () => {
    try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return `process-${process.pid}`; }
  },
};

export class PaymentClock {
  #sources: ClockSources;
  #boot: string;
  #base: number;
  #uptime0: number;

  /** `last`: the mark saved with the payments, if any. */
  constructor(last: ClockMark | null, sources: ClockSources = systemClock) {
    this.#sources = sources;
    this.#boot = sources.boot();
    this.#uptime0 = sources.uptime();
    const sameBoot = last && last.boot === this.#boot && last.uptime <= this.#uptime0;
    this.#base = sameBoot ? last.at + (this.#uptime0 - last.uptime) * 1000 : Math.max(sources.wall(), last?.at ?? 0);
  }

  now(): number {
    return this.#base + Math.max(0, this.#sources.uptime() - this.#uptime0) * 1000;
  }

  /** To save with the payments. */
  mark(): ClockMark {
    return { boot: this.#boot, uptime: this.#sources.uptime(), at: this.now() };
  }
}
