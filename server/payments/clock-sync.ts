/**
 * Is this PC's clock set automatically (NTP)? A QR code is timed from the invoice's own date by
 * this clock: if it is only set by hand it can be minutes out, and a code could be shown long
 * after it stopped being payable. Asked of systemd (`timedatectl`), read-only, with a timeout,
 * afresh for every code (a clock can stop being synchronised at any time); requests at the same
 * moment share one question.
 */
import { execFile } from 'node:child_process';

export type ClockSynced = () => Promise<boolean>;
/** Runs `timedatectl show -p NTPSynchronized --value`; its output, or a rejection. */
export type TimedatectlRun = () => Promise<string>;

const TIMEOUT_MS = 3000;

const runTimedatectl: TimedatectlRun = () => new Promise((resolve, reject) => {
  execFile('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], { timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
    if (err) reject(err); else resolve(String(stdout));
  });
});

/** "yes" only: anything else (no, no systemd, a timeout) is not synchronised. */
export function clockSynced(run: TimedatectlRun = runTimedatectl): ClockSynced {
  let asking: Promise<boolean> | null = null;
  return () => {
    asking ??= run().then((out) => out.trim() === 'yes', () => false).finally(() => { asking = null; });
    return asking;
  };
}
