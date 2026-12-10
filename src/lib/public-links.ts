/**
 * What may be said in public about an episode. Nostr posts and statuses are public, and paid
 * feeds carry a personal token in their feed and audio addresses, and sometimes in their links.
 * So an address is only posted if it is plain, and nothing is that carries one of those tokens.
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
    for (const part of url?.pathname.split('/') ?? []) if (looksLikeToken(part)) found.add(decoded(part));
  }
  return [...found];
}

/** A long, random-looking piece of a feed address's path: possibly the listener's own token. */
const looksLikeToken = (part: string): boolean => /^[\w.~-]{16,}$/.test(part) && /\d/.test(part) && /[a-z]/i.test(part) && !/^[a-z]+(?:-[a-z]+)+/i.test(part);

/**
 * Plain: https, with no login, nothing after a "?" or "#", and no piece of the path that is a long
 * random-looking code. Anything else could be the listener's own, whatever the feed calls it. A
 * few public pages are like that too (some hosts' episode ids): a post then has the show's page.
 */
function isPlain(address: string): boolean {
  const url = parse(address);
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(address)) return false;
  return url.pathname.split('/').every((part) => !UUID.test(part) && decoded(part).split(/[^a-z0-9]+/i).every((word) => word.length < 16 || !/\d/.test(word)));
}

function isPrivate(text: string, episode: Episode, show?: Show): boolean {
  if ([episode.enclosure.url, episode.showKey, show?.key, show?.feedUrl].includes(text)) return true;
  const url = parse(text);
  if (url && (url.username || url.password)) return true;
  const plain = decoded(text);
  return secretsOf(episode, show).some((secret) => text.includes(secret) || plain.includes(secret));
}

/** Anything in a title that looks like a web address. */
const ADDRESS = /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/i;

/**
 * The episode's and the show's titles, for a post: none at all if either title contains a web
 * address, or the feed's address (as subscribed, as pinned or as last read) has a login, anything
 * after a "?" or "#", or a piece that looks like a private token, or a title quotes one of those
 * tokens. A private feed's titles can carry the listener's own link.
 */
export function publicTitles(episode: Episode, show?: Show): { title: string; by: string } | undefined {
  const feeds = [episode.showKey, show?.key, show?.feedUrl, show?.finalUrl, show?.pinned?.finalUrl, episode.feed?.finalUrl].filter((a): a is string => !!a);
  if (feeds.some((address) => { const url = parse(address); return !url || url.username || url.password || /[?#]/.test(address) || url.pathname.split('/').some(looksLikeToken); })) return undefined;
  const title = episode.title, by = show?.title ?? '';
  if ([title, by].some((text) => ADDRESS.test(text))) return undefined;
  if ([title, by].some((text) => feeds.some((address) => text.includes(address)) || isPrivate(text, episode, show))) return undefined;
  return { title, by };
}

/** The episode's web page, else the show's, if it is plain; never the audio or the feed. */
export function publicLink(episode: Episode, show?: Show): string | undefined {
  return [episode.link, show?.link].find((link) => !!link && isPlain(link) && !isPrivate(link, episode, show)) || undefined;
}

/** The episode's id, unless it is an address that isn't plain (a missing guid falls back to the audio's). */
export function publicGuid(episode: Episode, show?: Show): string | undefined {
  const { guid } = episode;
  if (!guid || guid.length > MAX_ID || /\p{Cc}/u.test(guid) || isPrivate(guid, episode, show)) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(guid) && !isPlain(guid) ? undefined : guid;
}

/** The show's id. The Podcasting 2.0 one is always a UUID; a feed that puts anything else there isn't quoted. */
export function publicShowGuid(episode: Episode, show?: Show): string | undefined {
  const guid = show?.podcastGuid;
  return guid && UUID.test(guid) && !isPrivate(guid, episode, show) ? guid : undefined;
}
