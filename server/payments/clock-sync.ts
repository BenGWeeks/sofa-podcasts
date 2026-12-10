/**
 * Is this PC's clock set automatically (NTP)? A QR code is timed from the invoice's own date by
 * this clock: if it is only set by hand it can be minutes out, and a code could be shown long
 * after it stopped being payable. Asked of systemd (`timedatectl`), read-only, with a timeout,
 * and remembered for a minute either way.
 */
import { execFile } from 'node:child_process';

export type ClockSynced = () => Promise<boolean>;
/** Runs `timedatectl show -p NTPSynchronized --value`; its output, or a rejection. */
export type TimedatectlRun = () => Promise<string>;

export const CLOCK_SYNC_CACHE_MS = 60_000;
const TIMEOUT_MS = 3000;

const runTimedatectl: TimedatectlRun = () => new Promise((resolve, reject) => {
  execFile('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], { timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
    if (err) reject(err); else resolve(String(stdout));
  });
});

/** "yes" only: anything else (no, no systemd, a timeout) is not synchronised. */
export function clockSynced(run: TimedatectlRun = runTimedatectl, now: () => number = () => performance.now()): ClockSynced {
  let cached: { at: number; synced: boolean } | null = null;
  let asking: Promise<boolean> | null = null;
  return async () => {
    if (cached && now() - cached.at < CLOCK_SYNC_CACHE_MS) return cached.synced;
    asking ??= run().then((out) => out.trim() === 'yes', () => false).then((synced) => {
      cached = { at: now(), synced };
      asking = null;
      return synced;
    });
    return asking;
  };
}
