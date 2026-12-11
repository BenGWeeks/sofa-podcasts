/** The contract between the TV page and its small local server (server/api.ts). */

/**
 * Every request from the page carries this header. A page on another site cannot add it
 * without a CORS preflight, which the server refuses, so other sites cannot use the server.
 */
export const CLIENT_HEADER = 'x-sofa-podcasts';

export interface PodcastSummary {
  /** The RSS feed; '' for a chart entry whose feed is not known yet (then `itunesId` finds it). */
  feedUrl: string;
  /** Apple's id, for results that came from Apple. */
  itunesId?: string;
  title: string;
  author: string;
  image: string;
  description?: string;
  podcastGuid?: string;
  /**
   * The directory says the feed carries a `podcast:value` block (Lightning payment details), so
   * its shows can be tipped. Only a hint: who gets paid is read from the feed itself.
   */
  value?: true;
  /** Where the result came from. */
  source: DiscoverySource;
}

export type DiscoverySource = 'podcastindex' | 'itunes';

/**
 * GET /api/episode-by-guid: a show (by its podcast:guid) and one of its episodes (by its guid),
 * as Podcast Index lists them: for Home's rows from Nostr, whose notes carry only those ids.
 */
/** What an episode with no title is called (the feed parser, and Podcast Index's answers): never a name for Home's rows from Nostr. */
export const UNTITLED_EPISODE = 'Untitled episode';

/**
 * The `untitled` flag for an episode whose given title is `given` ('' for none): true with no
 * title; false, said outright, for a real title that happens to be the placeholder's words (so
 * it is never read as a record saved before the flag, see realTitle); otherwise left out.
 */
export function untitledFlag(given: string): { untitled?: boolean } {
  return !given ? { untitled: true } : given === UNTITLED_EPISODE ? { untitled: false } : {};
}

export interface GuidEpisode {
  show: PodcastSummary;
  /** `untitled`: Podcast Index had no title for it (`title` is our placeholder); false: a real title (untitledFlag). */
  episode: { guid: string; title: string; untitled?: boolean };
}

/** Home's row of value-enabled shows from Podcast Index (only with a key). */
export const LIGHTNING_ROW = { id: 'lightning', title: 'Lightning shows' } as const;
/** A discovery row on Home: one of Apple's charts, or the Lightning shows. */
export type RowId = ChartId | typeof LIGHTNING_ROW.id;

/** The charts on Home. `genre` is Apple's genre id, `category` the Podcast Index name for it. */
export const CHARTS = [
  { id: 'top', title: 'Trending', genre: 0, category: '' },
  { id: 'news', title: 'News', genre: 1489, category: 'News' },
  { id: 'comedy', title: 'Comedy', genre: 1303, category: 'Comedy' },
  { id: 'crime', title: 'True crime', genre: 1488, category: 'True Crime' },
  { id: 'history', title: 'History', genre: 1487, category: 'History' },
  { id: 'science', title: 'Science', genre: 1533, category: 'Science' },
] as const;
export type ChartId = typeof CHARTS[number]['id'];

/** `cancelled`: stopped by the viewer, so there is nothing to say (its message is empty). */
export type DictationError = 'locked' | 'busy' | 'invalid' | 'rate_limited' | 'failed' | 'unavailable' | 'cancelled';
/** POST /api/dictate: what the viewer said, or a short message to show. */
export type DictationReply = { ok: true; text: string } | { ok: false; error: DictationError; message: string };

/** Settings → Discovery's switches, kept by the server: a source switched off is never contacted. */
export interface SourceSwitches {
  /** Apple Podcasts: charts and search. */
  apple: boolean;
  /** Podcast Index's Lightning shows and search (only with a key). */
  lightning: boolean;
}

export interface ServerConfig {
  /** The discovery switches as the server keeps them. */
  sources: SourceSwitches;
  /** The saved switches couldn't be read at start: both are off until the owner changes one. */
  sourcesUnreadable?: true;
  /** Sofa's control socket is there: voice search can be offered. */
  dictation: boolean;
  /** `podcastindex` when a Podcast Index key is set in .env (only that: the key never reaches the page). */
  discovery: DiscoverySource;
  nostrRelays: string[];
  version: string;
}
