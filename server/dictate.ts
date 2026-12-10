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
/** Sofa records and transcribes for up to about 30 s; a little longer, so its own answer wins. */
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
  busy: 'Sofa is already listening. Try again in a moment.',
  invalid: 'This version of Sofa can’t do voice search yet.',
  rate_limited: 'Too many tries. Wait a minute, then try again.',
  failed: 'That didn’t work. Try again, or use the keyboard.',
  unavailable: 'Voice search isn’t available right now.',
};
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
    return text ? { ok: true, text } : dictationFailure('failed', 'Sofa didn’t catch that. Try again.');
  }
  const code = raw.error;
  if (code === 'locked' || code === 'busy' || code === 'invalid' || code === 'rate_limited') return dictationFailure(code);
  // Sofa's own words say why ("Local speech recognition is unavailable").
  return dictationFailure('failed', printable(raw.message, 120) || MESSAGES.failed);
}

/** Ask Sofa to listen. Never rejects. Aborting closes the socket, which tells Sofa to stop. */
export function dictate(path: string, signal: AbortSignal, timeoutMs = DICTATE_TIMEOUT_MS): Promise<DictationReply> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(dictationFailure('failed')); return; }
    const socket = connect(path);
    let buffer = Buffer.alloc(0);
    const finish = (reply: DictationReply) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(reply);
    };
    const onAbort = () => finish(dictationFailure('failed'));
    const timer = setTimeout(() => finish(dictationFailure('failed', 'Sofa took too long to answer. Try again.')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    // Written, not ended: a closed connection is how Sofa learns the viewer gave up.
    socket.on('connect', () => socket.write(REQUEST));
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end >= 0) finish(parseReply(buffer.subarray(0, end).toString('utf8')));
      else if (buffer.length > MAX_REPLY_BYTES) finish(dictationFailure('failed'));
    });
    socket.on('error', () => finish(dictationFailure('unavailable')));
    socket.on('close', () => finish(dictationFailure('failed')));
  });
}
