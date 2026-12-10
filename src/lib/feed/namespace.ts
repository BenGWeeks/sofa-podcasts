/**
 * The Podcasting 2.0 namespace: which namespace URIs count as `podcast:`. One list, used by both
 * the library's reader (xml.ts) and the strict reader a boost uses (strict.ts).
 *
 * Payment details (`podcast:value` and its `valueRecipient`s) are read exactly everywhere: this
 * list compared exactly, exact local names, direct children (strict.ts's namedPodcast), on the show
 * page as in Boost, so the two can't disagree about who a show pays. The library reads everything
 * else (comments' opt-out, chapters, transcripts, the show's guid...) leniently, as before: this
 * list case aside, and a literal `podcast:` prefix whatever it is bound to.
 *
 * - `https://podcastindex.org/namespace/1.0`: the namespace as the spec gives it now.
 * - `https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md`: the address the
 *   spec gave first. Feeds made then still declare it, Podcasting 2.0's own among them. Also
 *   accepted with the organisation's name in lower case, as some feeds write it.
 *
 * isPodcastNamespace compares exactly (case counts), as XML compares namespace names.
 */
export const PODCAST_NS = 'https://podcastindex.org/namespace/1.0';

/** The address the spec gave first, as it published it. */
export const LEGACY_PODCAST_NS = 'https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md';

/** Every URI that means the podcast namespace, the current one first. */
export const PODCAST_NAMESPACES: readonly string[] = [PODCAST_NS, LEGACY_PODCAST_NS, LEGACY_PODCAST_NS.replace('Podcastindex-org', 'podcastindex-org')];

/** Is this namespace URI (an element's `namespaceURI`) the podcast namespace? */
export function isPodcastNamespace(uri: string | null | undefined): boolean {
  return typeof uri === 'string' && PODCAST_NAMESPACES.includes(uri);
}
