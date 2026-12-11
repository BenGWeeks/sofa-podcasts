/** Small helpers for reading feeds whatever prefix or namespace URI they use. */
import { PODCAST_NAMESPACES } from './namespace.ts';

export const NS = {
  /**
   * The one list Boost's strict reader uses too (namespace.ts). Here, for everything but payment
   * details, compared leniently like the others (case aside); payment details are read exactly
   * (parse.ts, with strict.ts's namedPodcast), as Boost reads them.
   */
  podcast: PODCAST_NAMESPACES,
  itunes: ['http://www.itunes.com/dtds/podcast-1.0.dtd', 'https://www.itunes.com/dtds/podcast-1.0.dtd'],
  content: ['http://purl.org/rss/1.0/modules/content/'],
  media: ['http://search.yahoo.com/mrss/'],
};

export type Prefix = keyof typeof NS | '';

/** Does `el` have this name? '' prefix: a plain RSS element (no namespace). */
export function isNamed(el: Element, prefix: Prefix, name: string): boolean {
  const local = (el.localName || '').toLowerCase();
  const nodeName = el.nodeName.toLowerCase();
  if (!prefix) return !el.namespaceURI || el.namespaceURI === 'http://www.w3.org/1999/xhtml' ? nodeName === name.toLowerCase() : false;
  if (local === name.toLowerCase() && el.namespaceURI && NS[prefix].some((ns) => ns.toLowerCase() === el.namespaceURI!.toLowerCase())) return true;
  // Feeds that use the prefix without declaring it (parsed leniently).
  return nodeName === `${prefix}:${name}`.toLowerCase();
}

export function children(el: Element | null | undefined, prefix: Prefix, name: string): Element[] {
  if (!el) return [];
  return Array.from(el.children).filter((c) => isNamed(c, prefix, name));
}

export function child(el: Element | null | undefined, prefix: Prefix, name: string): Element | undefined {
  return children(el, prefix, name)[0];
}

export function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').trim();
}

export function attr(el: Element | null | undefined, name: string): string {
  return (el?.getAttribute(name) ?? '').trim();
}

function failed(doc: Document): boolean {
  return doc.getElementsByTagName('parsererror').length > 0;
}

const MAX_MISSING_PREFIXES = 40;
/** The namespace a prefix the feed never declared is given (declareMissingPrefixes), followed by the prefix. */
export const UNDECLARED_NS = 'urn:undeclared:';

/** Declare prefixes a feed uses without declaring (a common mistake), on its root element. */
export function declareMissingPrefixes(source: string): string {
  const declared = new Set(['xml', 'xmlns']);
  for (const m of source.matchAll(/\bxmlns:([\w.-]+)\s*=/g)) declared.add(m[1]!);
  const missing = new Set<string>();
  for (const m of source.matchAll(/<\/?([A-Za-z][\w.-]{0,30}):[A-Za-z]/g)) {
    if (!declared.has(m[1]!)) missing.add(m[1]!);
    if (missing.size >= MAX_MISSING_PREFIXES) break; // no real feed; the lenient parser can have it
  }
  if (!missing.size) return source;
  const decls = [...missing].map((p) => ` xmlns:${p}="${(NS as Record<string, readonly string[]>)[p]?.[0] ?? `${UNDECLARED_NS}${p}`}"`).join('');
  return source.replace(/<(rss|opml|feed|rdf:RDF)\b/, (m) => m + decls);
}

/** XML 1.0's NameStartChar, exactly (the spec's production [4]). */
const NAME_START = ':A-Z_a-z\\xC0-\\xD6\\xD8-\\xF6\\xF8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
/** XML 1.0's NameChar, exactly (production [4a]). */
const NAME_CHAR = `${NAME_START}\\-.0-9\\xB7\\u0300-\\u036F\\u203F-\\u2040`;
/**
 * An "&" that starts no entity (&name; &#123; &#x1F;), a name being any XML allows (so a feed's
 * own declared &_share; or &حصة٢; is kept, and a split that is one stays what it says).
 */
const BARE_AMPERSAND = new RegExp(`&(?!(?:[${NAME_START}][${NAME_CHAR}]*|#\\d+|#x[0-9A-Fa-f]+);)`, 'gu');

/** What may hold a bare "&" as it is, and what ends it: a processing instruction, a comment, CDATA. */
const KEPT_AS_IS = [['<?', '?>'], ['<!--', '-->'], ['<![CDATA[', ']]>']] as const;

/** A repair (repairAmpersands): the text, where "amp;" was put in it, and whether it got to the end. */
export interface AmpersandRepair {
  text: string;
  /** Offsets in `text` of each "amp;" put in (each just after the "&" it escapes), in order. */
  inserted: number[];
  /** False when a processing instruction, comment or CDATA never closes: the rest is left as it is. */
  complete: boolean;
}

/**
 * Every "&" that starts no entity written as "&amp;": the commonest reason a feed isn't
 * well-formed ("Arts & Culture"), so it is still read as XML (namespaces, CDATA and all). One
 * pass, left to right: at each "<", what starts there is looked at, and a processing instruction
 * ("<?" to "?>"), a comment ("<!--" to "-->") or CDATA ("<![CDATA[" to "]]>") is passed over
 * whole, as it is (whatever it holds, "<!--" in a processing instruction included). Only an "&"
 * outside those is considered. One that never closes ends it: the rest is left as it is
 * (incomplete), and the XML reader refuses it.
 */
export function repairAmpersands(source: string): AmpersandRepair {
  let out = '', from = 0, pos = 0;
  const inserted: number[] = [];
  const escape = (text: string) => {
    let last = 0;
    for (const m of text.matchAll(BARE_AMPERSAND)) {
      out += text.slice(last, m.index + 1);
      inserted.push(out.length);
      out += 'amp;';
      last = m.index + 1;
    }
    out += text.slice(last);
  };
  for (;;) {
    const lt = source.indexOf('<', pos);
    if (lt < 0) { escape(source.slice(from)); return { text: out, inserted, complete: true }; }
    const span = KEPT_AS_IS.find(([open]) => source.startsWith(open, lt));
    if (!span) { pos = lt + 1; continue; }
    escape(source.slice(from, lt));
    const close = source.indexOf(span[1], lt + span[0].length);
    if (close < 0) { out += source.slice(lt); return { text: out, inserted, complete: false }; }
    from = pos = close + span[1].length;
    out += source.slice(lt, from);
  }
}

/** The text repairAmpersands makes. */
export function escapeBareAmpersands(source: string): string {
  return repairAmpersands(source).text;
}

/**
 * Parse XML as received (well-formed XML keeps its exact meaning, its own declared entities
 * included); if it is not well formed, again with bare ampersands escaped (escapeBareAmpersands),
 * then with missing prefixes declared too, then leniently, as HTML (which loses namespaces, and
 * nests what follows a self-closed tag inside it: see parse.ts, Reading).
 */
export function parseXml(source: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(source, 'application/xml');
  if (!failed(doc)) return doc;
  const escaped = escapeBareAmpersands(source);
  if (escaped !== source) {
    const repaired = parser.parseFromString(escaped, 'application/xml');
    if (!failed(repaired)) return repaired;
  }
  const fixed = parser.parseFromString(declareMissingPrefixes(escaped), 'application/xml');
  if (!failed(fixed)) return fixed;
  return parser.parseFromString(source, 'text/html');
}

/** Turn HTML show notes into plain text. */
export function plainText(html: string, max = 4000): string {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(`<body>${html.slice(0, max * 10).replace(/<(br|\/p|\/li|\/h\d)\s*\/?>/gi, '$&\n')}</body>`, 'text/html');
  return (doc.body.textContent ?? '').replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim().slice(0, max);
}

/** http(s) addresses only; anything else (javascript:, data:) becomes ''. */
export function safeUrl(value: string, base?: string): string {
  if (!value || value.length > 4096) return '';
  try {
    const u = new URL(value, base);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch {
    return '';
  }
}
