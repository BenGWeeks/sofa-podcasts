/** OPML subscription lists, as other podcast apps export them. */
import { parseXml, safeUrl } from './xml.ts';

export interface OpmlFeed {
  title: string;
  feedUrl: string;
}

export function parseOpml(source: string): OpmlFeed[] {
  const doc = parseXml(source);
  const seen = new Set<string>();
  const out: OpmlFeed[] = [];
  for (const outline of Array.from(doc.getElementsByTagName('outline'))) {
    // Attribute names vary in case between apps (xmlUrl, xmlurl).
    const raw = outline.getAttribute('xmlUrl') ?? outline.getAttribute('xmlurl') ?? outline.getAttribute('url') ?? '';
    const feedUrl = safeUrl(raw.trim());
    if (!feedUrl || seen.has(feedUrl)) continue;
    seen.add(feedUrl);
    out.push({ feedUrl, title: (outline.getAttribute('title') ?? outline.getAttribute('text') ?? '').trim() || feedUrl });
  }
  return out;
}

/** An OPML file of the library, for taking subscriptions elsewhere. */
export function toOpml(feeds: OpmlFeed[]): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lines = feeds.map((f) => `    <outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.feedUrl)}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>Sofa Podcasts subscriptions</title></head>\n  <body>\n${lines.join('\n')}\n  </body>\n</opml>\n`;
}
