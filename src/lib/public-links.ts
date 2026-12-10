/**
 * What may be said in public about an episode. Nostr posts and statuses are public, and paid
 * feeds carry a personal token in their feed and audio addresses: those must never be posted.
 */
import type { Episode, Show } from './types.ts';

function isPrivate(address: string, episode: Episode, show?: Show): boolean {
  if ([episode.enclosure.url, episode.showKey, show?.key, show?.feedUrl].includes(address)) return true;
  try {
    const url = new URL(address);
    return !!(url.username || url.password);
  } catch { return false; }
}

/** The episode's web page, else the show's; never the audio or the feed. */
export function publicLink(episode: Episode, show?: Show): string | undefined {
  return [episode.link, show?.link].find((link) => !!link && !isPrivate(link, episode, show)) || undefined;
}

/** The episode's id, unless it is an address that could hold a token (a missing guid falls back to the audio's). */
export function publicGuid(episode: Episode): string | undefined {
  const { guid } = episode;
  return isPrivate(guid, episode) || /^https?:.*[?#]/i.test(guid) ? undefined : guid;
}
