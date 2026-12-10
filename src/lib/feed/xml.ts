/** Small helpers for reading feeds whatever prefix or namespace URI they use. */

export const NS = {
  podcast: ['https://podcastindex.org/namespace/1.0', 'https://github.com/podcastindex-org/podcast-namespace/blob/main/docs/1.0.md'],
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
  const decls = [...missing].map((p) => ` xmlns:${p}="${(NS as Record<string, string[]>)[p]?.[0] ?? `urn:undeclared:${p}`}"`).join('');
  return source.replace(/<(rss|opml|feed|rdf:RDF)\b/, (m) => m + decls);
}

/** Parse XML; if it is not well formed, try again with missing prefixes declared, then leniently. */
/** Documents that parsed as XML as they were, with no repair: only these are read strictly. */
const asWritten = new WeakSet<Document>();
export const parsedAsWritten = (doc: Document): boolean => asWritten.has(doc);

export function parseXml(source: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(source, 'application/xml');
  if (!failed(doc)) { asWritten.add(doc); return doc; }
  const fixed = parser.parseFromString(declareMissingPrefixes(source), 'application/xml');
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
