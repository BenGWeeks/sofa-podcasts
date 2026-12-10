/**
 * The strict readers shared by the library (inside its one, size-bounded parse of a feed) and a
 * boost (which reads the feed again): exact namespaces, direct children only.
 */
export const PODCAST_NS = 'https://podcastindex.org/namespace/1.0';

/** Direct children of `el` with exactly this namespace (null: none) and local name. */
export function named(el: Element, ns: string | null, local: string): Element[] {
  return Array.from(el.children).filter((c) => c.namespaceURI === ns && c.localName === local);
}

/**
 * The channel's own podcast:guid, read strictly: exactly one, in the podcast namespace exactly,
 * a direct child of the channel; otherwise none.
 */
export function channelGuidOf(channel: Element): string | undefined {
  const guids = named(channel, PODCAST_NS, 'guid');
  return guids.length === 1 ? (guids[0]!.textContent ?? '').trim() || undefined : undefined;
}

/** The one channel of a well-formed RSS document (an `rss` root in no namespace), else null. */
export function rssChannel(doc: Document): Element | null {
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== null || root.localName !== 'rss') return null;
  const channels = named(root, null, 'channel');
  return channels.length === 1 ? channels[0]! : null;
}
