/**
 * What may be said in public about an episode. Nostr posts and statuses are public, and paid
 * feeds carry a personal token in their feed and audio addresses: those must never be posted,
 * and neither may anything else that carries the same token.
 */
import type { Episode, Show } from './types.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_ID = 200;

function parse(address: string | undefined): URL | null {
  try { return address ? new URL(address) : null; } catch { return null; }
}

const decoded = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/**
 * The parts of the feed's and the audio's addresses that could be the listener's own: a login,
 * values after the "?" that are called a token or look like one, and long random-looking pieces
 * of the feed address's path. Too many at worst costs the post its link.
 */
function secretsOf(episode: Episode, show?: Show): string[] {
  const feeds = [episode.showKey, show?.key, show?.feedUrl].map(parse), audio = parse(episode.enclosure.url);
  const found = new Set<string>();
  for (const url of [...feeds, audio]) {
    if (!url) continue;
    for (const value of [decoded(url.username), decoded(url.password)]) if (value.length >= 3) found.add(value);
    for (const [name, value] of url.searchParams) {
      const called = /token|auth|key|secret|sig|user|member|subscriber|email|pass/i.test(name);
      if (value.length >= (called ? 4 : 6) && (called || /\d/.test(value) || value.length >= 16)) found.add(value);
    }
  }
  for (const url of feeds) {
    for (const part of url?.pathname.split('/') ?? []) if (/^[\w.~-]{16,}$/.test(part) && /\d/.test(part) && /[a-z]/i.test(part) && !/^[a-z]+(?:-[a-z]+)+/i.test(part)) found.add(decoded(part));
  }
  return [...found];
}

function isPrivate(text: string, episode: Episode, show?: Show): boolean {
  if ([episode.enclosure.url, episode.showKey, show?.key, show?.feedUrl].includes(text)) return true;
  const url = parse(text);
  if (url && (url.username || url.password)) return true;
  const plain = decoded(text);
  return secretsOf(episode, show).some((secret) => text.includes(secret) || plain.includes(secret));
}

/** The episode's web page, else the show's; never the audio or the feed. */
export function publicLink(episode: Episode, show?: Show): string | undefined {
  return [episode.link, show?.link].find((link) => !!link && !isPrivate(link, episode, show)) || undefined;
}

/** The episode's id, unless it is an address that could hold a token (a missing guid falls back to the audio's). */
export function publicGuid(episode: Episode, show?: Show): string | undefined {
  const { guid } = episode;
  if (!guid || guid.length > MAX_ID || /\p{Cc}/u.test(guid) || isPrivate(guid, episode, show)) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\/.*[?#@]/i.test(guid) ? undefined : guid;
}

/** The show's id. The Podcasting 2.0 one is always a UUID; a feed that puts anything else there isn't quoted. */
export function publicShowGuid(episode: Episode, show?: Show): string | undefined {
  const guid = show?.podcastGuid;
  return guid && UUID.test(guid) && !isPrivate(guid, episode, show) ? guid : undefined;
}
