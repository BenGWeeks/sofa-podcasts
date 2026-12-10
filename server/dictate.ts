/**
 * Voice search, done by Sofa. Sofa shows its own "Listening…" bar, records, and turns the
 * speech into words on this machine; this app only asks for the words over Sofa's control
 * socket. No microphone is touched here or in the page.
 *
 * One fixed request, one JSON line back. Nothing from the browser is passed on.
 */
import { lstatSync } from 'node:fs';
import { connect } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { DictationError, DictationReply } from '../shared/api.ts';

const REQUEST = `${JSON.stringify({ v: 1, cmd: 'dictate', appId: 'sofa-podcasts' })}\n`;
const MAX_REPLY_BYTES = 16 * 1024;
/** Sofa answers within 30 s; a little longer, so its own answer wins. */
export const DICTATE_TIMEOUT_MS = 35_000;

/** $XDG_RUNTIME_DIR/sofa-launcher/control.sock, or null without a usable runtime folder. */
export function sofaSocketPath(env: Record<string, string | undefined>): string | null {
  const dir = env.XDG_RUNTIME_DIR;
  return dir && isAbsolute(dir) && !dir.includes('\0') ? join(dir, 'sofa-launcher', 'control.sock') : null;
}

/** Is Sofa's socket there, and ours (this login's)? */
export function dictationAvailable(path: string | null): path is string {
  if (!path) return false;
  try {
    const stat = lstatSync(path);
    return stat.isSocket() && (typeof process.getuid !== 'function' || stat.uid === process.getuid());
  } catch { return false; }
}

const MESSAGES: Record<DictationError, string> = {
  locked: 'The TV is locked. Unlock it, then try again.',
  busy: 'Sofa is busy. Try again in a moment.',
  // An older Sofa, or the app's tile there has another id.
  invalid: 'Sofa isn’t set up for voice search in this app yet.',
  rate_limited: 'One moment, then try again.',
  cancelled: '',
  failed: 'That didn’t work. Try again, or use the keyboard.',
  unavailable: 'Voice search isn’t available right now.',
};
const NOTHING_HEARD = 'Didn’t catch that';
export const dictationFailure = (error: DictationError, message = MESSAGES[error]): DictationReply => ({ ok: false, error, message });

const printable = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max).trim() : '';

/** Sofa's one line, checked. */
export function parseReply(line: string): DictationReply {
  let raw: Record<string, unknown> | null = null;
  try { raw = JSON.parse(line) as Record<string, unknown> | null; } catch { /* refused below */ }
  if (!raw || typeof raw !== 'object') return dictationFailure('failed');
  if (raw.ok === true) {
    const text = printable(raw.text, 200);
    return text ? { ok: true, text } : dictationFailure('failed', NOTHING_HEARD);
  }
  const code = raw.error;
  if (code === 'locked' || code === 'busy' || code === 'invalid' || code === 'rate_limited') return dictationFailure(code);
  const message = printable(raw.message, 120);
  // Back, Home or another button stopped it: the viewer knows, so nothing is said.
  if (message === 'Cancelled') return dictationFailure('cancelled');
  // Otherwise Sofa's own words say why ("Didn’t catch that").
  return dictationFailure('failed', message || MESSAGES.failed);
}

/** Ask Sofa to listen. Never rejects. Aborting closes the socket, which tells Sofa to stop. */
export function dictate(path: string, signal: AbortSignal, timeoutMs = DICTATE_TIMEOUT_MS): Promise<DictationReply> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(dictationFailure('cancelled')); return; }
    const socket = connect(path);
    let buffer = Buffer.alloc(0);
    const finish = (reply: DictationReply) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(reply);
    };
    const onAbort = () => finish(dictationFailure('cancelled'));
    const timer = setTimeout(() => finish(dictationFailure('failed', 'Sofa took too long to answer. Try again.')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    // Written, not ended, and never sent twice: a closed connection is how Sofa learns the viewer gave up.
    socket.on('connect', () => socket.write(REQUEST));
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      // However it was cut into pieces on the way, a line that is too long is refused unread.
      if ((end >= 0 ? end : buffer.length) > MAX_REPLY_BYTES) finish(dictationFailure('failed'));
      else if (end >= 0) finish(parseReply(buffer.subarray(0, end).toString('utf8')));
    });
    socket.on('error', () => finish(dictationFailure('unavailable')));
    socket.on('close', () => finish(dictationFailure('failed')));
  });
}
