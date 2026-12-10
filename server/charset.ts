import { MIMEType } from 'node:util';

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

/** The names of a media type's parameters, in order, repeats kept (quoted values skipped whole). */
function parameterNames(contentType: string): string[] {
  const names: string[] = [];
  let i = contentType.indexOf(';');
  while (i >= 0 && i < contentType.length) {
    let j = i + 1;
    while (contentType[j] === ' ' || contentType[j] === '\t') j++;
    const eq = contentType.indexOf('=', j), semi = contentType.indexOf(';', j);
    if (eq < 0 || (semi >= 0 && semi < eq)) { i = semi; continue; }
    names.push(contentType.slice(j, eq).trim().toLowerCase());
    let k = eq + 1;
    if (contentType[k] === '"') {
      for (k++; k < contentType.length && contentType[k] !== '"'; k++) if (contentType[k] === '\\') k++;
    }
    i = contentType.indexOf(';', k);
  }
  return names;
}

/**
 * The Content-Type's charset, read structurally (Node's MIMEType): undefined when there is none.
 * A header that doesn't parse, or names a charset more than once, is refused.
 */
function headerCharsetStrict(contentType: string): string | undefined {
  if (!contentType) return undefined;
  let type: MIMEType;
  try { type = new MIMEType(contentType); } catch { throw new NotUtf8('The feed’s type can’t be read'); }
  const named = parameterNames(contentType).filter((n) => n === 'charset').length;
  if (named > 1) throw new NotUtf8('The feed names its charset twice');
  const charset = type.params.get('charset');
  // A charset the scan sees but the parser couldn't read (`charset =windows-1252`): refused, not taken as none.
  if (named === 1 && charset === null) throw new NotUtf8('The feed’s charset can’t be read');
  return charset ?? undefined;
}

const MAX_DECLARATION = 1024;

/**
 * The encoding an XML declaration names, if the text starts with one: `<?xml` and whitespace at
 * the very start (after a byte order mark), up to its `?>` within the first 1 KB. Another
 * processing instruction (`<?xml-stylesheet`) is not a declaration. undefined: no declaration,
 * or one that names no encoding. A declaration that doesn't end in time is refused.
 */
function declaredEncoding(rest: Uint8Array): string | undefined {
  const head = new TextDecoder('latin1').decode(rest.subarray(0, MAX_DECLARATION));
  if (!/^<\?xml[ \t\r\n]/.test(head)) return undefined;
  const end = head.indexOf('?>');
  if (end < 0) throw new NotUtf8('The feed’s XML declaration can’t be read');
  return /\bencoding\s*=\s*["']([^"']*)["']/.exec(head.slice(0, end))?.[1];
}

/**
 * UTF-8, and only if everything agrees (for payment details: a byte read another way can change
 * an account name). A UTF-8 byte order mark or none; an XML declaration that names UTF-8, or
 * none; a Content-Type with one charset parameter of utf-8, or none; and bytes that are all
 * valid UTF-8. Anything else is refused, never guessed.
 */
export function strictUtf8(bytes: Uint8Array, contentType = ''): string {
  const header = headerCharsetStrict(contentType);
  if (header !== undefined && header.toLowerCase() !== 'utf-8') throw new NotUtf8('The feed is not UTF-8');
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const named = declaredEncoding(bom ? bytes.subarray(3) : bytes);
  if (named !== undefined && named.toLowerCase() !== 'utf-8') throw new NotUtf8('The feed is not UTF-8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new NotUtf8('The feed is not UTF-8'); }
}
