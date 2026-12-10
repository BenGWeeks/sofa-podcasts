/** Bytes to text, for feeds and other files that are not all UTF-8 and do not all say so. */

function decoder(label: string | undefined): TextDecoder | null {
  if (!label) return null;
  try { return new TextDecoder(label.trim().toLowerCase()); } catch { return null; } // not a known charset
}

/** The charset named in a Content-Type header. */
export function headerCharset(contentType: string): string | undefined {
  return /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType)?.[1];
}

/** The charset named in an XML declaration, which is plain ASCII in every charset that matters here. */
export function xmlCharset(bytes: Uint8Array): string | undefined {
  const start = new TextDecoder('latin1').decode(bytes.subarray(0, 200));
  return /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(start)?.[1];
}

/**
 * A byte order mark decides, whatever else is claimed; so does XML that plainly starts in UTF-16.
 * Otherwise text that is valid UTF-8 is UTF-8, whatever it says (servers often claim another
 * charset by default, and other text is almost never valid UTF-8 by chance). Then what the header
 * says, then what the XML says, then UTF-8 with its errors marked.
 */
export function decodeText(bytes: Uint8Array, contentType = ''): string {
  const starts = (...mark: number[]) => mark.every((b, i) => bytes[i] === b);
  if (starts(0xef, 0xbb, 0xbf)) return new TextDecoder('utf-8').decode(bytes);
  if (starts(0xff, 0xfe) || starts(0x3c, 0, 0x3f, 0)) return new TextDecoder('utf-16le').decode(bytes);
  if (starts(0xfe, 0xff) || starts(0, 0x3c, 0, 0x3f)) return new TextDecoder('utf-16be').decode(bytes);
  // UTF-16 is only believed of text that has the zero bytes it would have.
  const believable = (d: TextDecoder | null) => (d && d.encoding.startsWith('utf-16') && !bytes.subarray(0, 200).includes(0) ? null : d);
  const claimed = believable(decoder(headerCharset(contentType))) ?? believable(decoder(xmlCharset(bytes)));
  // These are valid UTF-8 byte for byte, yet mean something else: believe the claim.
  const sevenBit = !!claimed && /^(utf-16|iso-2022)/.test(claimed.encoding);
  if (!sevenBit) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
  }
  return (claimed ?? new TextDecoder('utf-8')).decode(bytes);
}

export class NotUtf8 extends Error {}

/**
 * UTF-8, and only if everything agrees (for payment details: a byte read another way can change
 * an account name). A UTF-8 byte order mark or none; an XML declaration at the very start that
 * names UTF-8, or none; a Content-Type charset of utf-8, or none; and bytes that are all valid
 * UTF-8. Anything else is refused, never guessed.
 */
export function strictUtf8(bytes: Uint8Array, contentType = ''): string {
  const header = headerCharset(contentType);
  if (header !== undefined && header.toLowerCase() !== 'utf-8') throw new NotUtf8('The feed is not UTF-8');
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const rest = bom ? bytes.subarray(3) : bytes;
  const head = new TextDecoder('latin1').decode(rest.subarray(0, 200));
  if (head.startsWith('<?xml')) {
    const declaration = /^<\?xml[^>]*?\?>/.exec(head)?.[0];
    if (!declaration) throw new NotUtf8('The feed is not UTF-8');
    const named = /\bencoding\s*=\s*["']([^"']*)["']/.exec(declaration)?.[1];
    if (named !== undefined && named.toLowerCase() !== 'utf-8') throw new NotUtf8('The feed is not UTF-8');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new NotUtf8('The feed is not UTF-8'); }
}
