/**
 * The server's only logger. Every line goes through `redact`, so a wallet connection string, a
 * secret or an API key can never reach the terminal or the journal, even inside an error.
 */

const PATTERNS: RegExp[] = [
  /nostr\+walletconnect:\/\/[^\s"'<>]*/gi,
  /bunker:\/\/[^\s"'<>]*/gi,
  /nostrconnect:\/\/[^\s"'<>]*/gi,
  /\bnsec1[02-9ac-hj-np-z]{20,}/gi,
  /([?&](?:secret|key|token)=)[^&\s"'<>]*/gi,
  /\b[0-9a-f]{64}\b/gi,
];

const extraSecrets = new Set<string>();

/** Remember a value (an API secret from .env) that must never be printed. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) extraSecrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const secret of extraSecrets) out = out.split(secret).join('[redacted]');
  for (const re of PATTERNS) out = out.replace(re, (match, prefix?: string) => (typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}[redacted]` : '[redacted]'));
  return out;
}

function format(parts: unknown[]): string {
  return redact(parts.map((p) => (p instanceof Error ? p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
}

export const log = {
  info: (...parts: unknown[]) => console.log(`[sofa-podcasts] ${format(parts)}`),
  warn: (...parts: unknown[]) => console.warn(`[sofa-podcasts] ${format(parts)}`),
  error: (...parts: unknown[]) => console.error(`[sofa-podcasts] ${format(parts)}`),
};
