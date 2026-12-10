/** The strict readers a boost uses on its own read of the feed: exact namespaces, direct children only. */
import { isPodcastNamespace, PODCAST_NS } from './namespace.ts';

export { PODCAST_NS };

/** Direct children of `el` with exactly this namespace (null: none) and local name. */
export function named(el: Element, ns: string | null, local: string): Element[] {
  return Array.from(el.children).filter((c) => c.namespaceURI === ns && c.localName === local);
}

/**
 * Direct children of `el` in the podcast namespace (any of its URIs, exactly: namespace.ts) with
 * this local name.
 */
export function namedPodcast(el: Element, local: string): Element[] {
  return Array.from(el.children).filter((c) => isPodcastNamespace(c.namespaceURI) && c.localName === local);
}

/**
 * The channel's own podcast:guid, read strictly: exactly one, in the podcast namespace exactly,
 * a direct child of the channel; otherwise none (one under each of two podcast URIs is two).
 */
export function channelGuidOf(channel: Element): string | undefined {
  const guids = namedPodcast(channel, 'guid');
  return guids.length === 1 ? (guids[0]!.textContent ?? '').trim() || undefined : undefined;
}

/** The one channel of a well-formed RSS document (an `rss` root in no namespace), else null. */
export function rssChannel(doc: Document): Element | null {
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== null || root.localName !== 'rss') return null;
  const channels = named(root, null, 'channel');
  return channels.length === 1 ? channels[0]! : null;
}
