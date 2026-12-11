/**
 * RSS 2.0 podcast feeds, with the iTunes tags and the Podcasting 2.0 namespace
 * (podcast:guid, podcast:value, podcast:chapters, podcast:transcript, podcast:medium).
 */
import { UNTITLED_EPISODE, untitledFlag } from '../../../shared/api.ts';
import type { Episode, Show, TranscriptLink } from '../types.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../value.ts';
import { namedPodcast } from './strict.ts';
import { attr, child, children, parseXml, plainText, safeUrl, text } from './xml.ts';

export class FeedError extends Error {}

export const MAX_EPISODES = 300;
/** Parsing happens on the page: more than this would freeze it for seconds. Plenty for MAX_EPISODES. */
export const MAX_FEED_CHARS = 5_000_000;
const MAX_TITLE = 300;
export const MAX_GUID = 1000;
/** Episodes looked at, at each end of a very large feed, to see which end has the newest. */
const SAMPLE = 5;

/**
 * Where episodes start and end. Show notes are skipped (CDATA, and comments): they may talk about
 * "<item>" too. Positions are in the text itself: a lower-cased copy can be longer ("İ").
 */
function itemTags(xml: string): { starts: number[]; ends: number[] } {
  const starts: number[] = [], ends: number[] = [];
  const tag = /<!\[CDATA\[|<!--|<item[\s>]|<\/item>/gi;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    if (m[0].startsWith('<!')) {
      const close = m[0] === '<!--' ? '-->' : ']]>', end = xml.indexOf(close, tag.lastIndex);
      if (end < 0) break; // never closed: the rest is not XML
      tag.lastIndex = end + close.length;
    } else (m[0].startsWith('</') ? ends : starts).push(m.index);
  }
  return { starts, ends };
}

/**
 * A feed cut down to MAX_FEED_CHARS, at whole episodes. Shows with thousands of episodes have
 * feeds of 10 MB and more; only the newest episodes are kept anyway. Those come first in nearly
 * every feed, but if the dates say they are last, the end is kept instead.
 */
export function trimFeed(xml: string, max = MAX_FEED_CHARS): string {
  if (xml.length <= max) return xml;
  const { starts, ends } = itemTags(xml);
  const first = starts[0] ?? -1, close = ends.at(-1) ?? -1, end = close + '</item>'.length;
  if (first < 0 || first > max || close < first) throw new FeedError('That feed is too big');
  const dateAt = (from: number) => Date.parse(/<pubDate[^>]*>\s*(?:<!\[CDATA\[)?([^<\]]+)/i.exec(xml.slice(from, from + 100_000))?.[1]?.trim() ?? '') || 0;
  // The newest of a few at each end: one old trailer pinned to the top says nothing about the rest.
  const newest = (some: number[]) => Math.max(...some.map(dateAt));
  // What follows the last episode closes the feed; it can hold channel details, but not megabytes.
  // It is counted first: the episodes get what is left, so the whole stays within `max`.
  const after = xml.slice(end), tail = after.length < 100_000 ? after : '</channel></rss>';
  const room = max - first - tail.length;
  const newestLast = newest(starts.slice(-SAMPLE)) > newest(starts.slice(0, SAMPLE));
  const from = newestLast ? starts.find((s) => end - s <= room) : first;
  const to = newestLast || end - first <= room ? end : starts.findLast((s) => s > first && s - first <= room);
  if (room <= 0 || from === undefined || to === undefined) throw new FeedError('That feed is too big');
  return xml.slice(0, first) + xml.slice(from, to) + tail;
}

/**
 * CDATA made plain text (its "<" and "&" escaped, so nothing in it reads as a tag) and comments
 * taken out: one pass, as itemTags. An unclosed one ends the text.
 */
function inert(s: string): string {
  let out = '', at = 0;
  const open = /<!\[CDATA\[|<!--/g;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    out += s.slice(at, m.index);
    const close = m[0] === '<!--' ? '-->' : ']]>', end = s.indexOf(close, open.lastIndex);
    if (m[0] !== '<!--') out += s.slice(open.lastIndex, end < 0 ? s.length : end).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (end < 0) return out;
    at = open.lastIndex = end + close.length;
  }
  return out + s.slice(at);
}

/** XML's five named entities and numeric ones, as the parser reads them. */
const decodeEntities = (s: string): string => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/gi, (whole, hex: string, dec: string, named: string) => {
  if (named) return ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[named.toLowerCase()]!;
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

/** A podcast:socialInteract (any prefix) saying protocol "disabled", in inert text. */
const OPT_OUT_TAG = /<(?:[\w.-]+:)?socialInteract\b[^>]*>/gi;
const saysDisabled = (s: string): boolean => [...s.matchAll(OPT_OUT_TAG)].some((m) => /\bprotocol\s*=\s*(["'])\s*disabled\s*\1/i.test(m[0]));

/** Every element called `name` (any prefix), with what is in it, taken out (one pass; an unclosed one ends the text). */
function withoutElements(s: string, name: string): string {
  let out = '', at = 0;
  const open = new RegExp(`<(?:[\\w.-]+:)?${name}[\\s>]`, 'gi'), close = new RegExp(`</(?:[\\w.-]+:)?${name}\\s*>`, 'gi');
  for (let m = open.exec(s); m; m = open.exec(s)) {
    out += s.slice(at, m.index);
    close.lastIndex = open.lastIndex;
    const c = close.exec(s);
    if (!c) return out;
    at = open.lastIndex = c.index + c[0].length;
  }
  return out + s.slice(at);
}

/**
 * The publisher's explicit no's, read from the whole text as it came, before anything else is
 * done to it: before a big feed is cut down (trimFeed), before an episode without a playable
 * enclosure is dropped, and before repeats are merged. `items`: the guid of every <item> whose own
 * podcast:socialInteract says "disabled" (one with no guid can't be named, and is skipped).
 * `show`: the channel's own says so (outside every item, a live item's not counted). One pass of
 * cheap tag scans, whatever the size.
 */
export function scanOptOuts(xml: string): { show: boolean; items: string[] } {
  const { starts, ends } = itemTags(xml);
  const items: string[] = [];
  let outside = '', at = 0, e = 0;
  for (const start of starts) {
    if (start < at) continue; // inside the item before (not XML a parser would take; skipped)
    while (e < ends.length && ends[e]! < start) e++;
    const end = ends[e];
    if (end === undefined) break;
    outside += xml.slice(at, start);
    const item = inert(xml.slice(start, end));
    const guid = /<guid\b[^>]*>([^<]*)<\/guid\s*>/i.exec(item)?.[1];
    const named = guid === undefined ? '' : decodeEntities(guid).trim().slice(0, MAX_GUID);
    if (named && saysDisabled(item)) items.push(named);
    at = end + '</item>'.length;
    e++;
  }
  outside += xml.slice(at);
  return { show: saysDisabled(withoutElements(inert(outside), 'liveItem')), items: [...new Set(items)] };
}

/** "1:02:03", "62:03", "3723" or "3723.5" → seconds. */
export function parseDuration(value: string): number {
  const v = value.trim();
  if (!v) return 0;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v));
  const parts = v.split(':').map((p) => Number(p));
  if (parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return 0;
  return Math.round(parts.reduce((total, p) => total * 60 + p, 0));
}

function parseValue(el: Element | undefined): ValueBlock | undefined {
  if (!el) return undefined;
  // Payment details are read by their exact names (namespace and local name, direct children), as
  // Boost reads them (strict.ts), so the show page never counts a recipient Boost wouldn't pay.
  const recipients = namedPodcast(el, 'valueRecipient').map((r) => ({
    name: attr(r, 'name'),
    type: attr(r, 'type').toLowerCase(),
    address: attr(r, 'address'),
    split: Number(attr(r, 'split')),
    fee: attr(r, 'fee').toLowerCase() === 'true',
    // As written (not trimmed), and present-but-empty stays empty: cleanRecipient refuses an
    // inexact or incomplete routing record rather than paying the node untagged.
    customKey: r.getAttribute('customKey') ?? undefined,
    customValue: r.getAttribute('customValue') ?? undefined,
  }));
  return cleanValueBlock({ type: attr(el, 'type'), method: attr(el, 'method'), suggested: attr(el, 'suggested'), recipients, format: VALUE_FORMAT }) ?? undefined;
}

/**
 * The first usable lightning value block among an element's podcast:value children. An episode
 * (`own`) with any podcast:value block of its own (whatever its type or method, even with none
 * given) has overridden the show's: if none of its blocks is usable, it gets an unusable block,
 * never nothing, since "no episode block" would pay the show's recipients instead.
 */
export function lightningValue(el: Element, own = false): ValueBlock | undefined {
  const blocks = namedPodcast(el, 'value');
  for (const v of blocks) {
    const block = parseValue(v);
    if (block) return block;
  }
  return own && blocks.length ? unusableValue(attr(blocks[0]!, 'method').toLowerCase().slice(0, 40) || 'unknown') : undefined;
}

function image(el: Element, base: string): string {
  const itunes = attr(child(el, 'itunes', 'image'), 'href');
  const podcastImage = children(el, 'podcast', 'image').map((i) => attr(i, 'href')).find(Boolean);
  const rss = text(child(child(el, '', 'image'), '', 'url'));
  return safeUrl(itunes || rss || podcastImage || '', base);
}

function linkOf(el: Element, base: string): string {
  const link = child(el, '', 'link');
  return safeUrl(text(link) || attr(link, 'href'), base);
}

function transcripts(el: Element, base: string): TranscriptLink[] {
  return children(el, 'podcast', 'transcript').slice(0, 20).flatMap((t) => {
    const url = safeUrl(attr(t, 'url'), base);
    if (!url) return [];
    const out: TranscriptLink = { url, type: attr(t, 'type').toLowerCase() };
    const language = attr(t, 'language');
    if (language) out.language = language;
    return [out];
  });
}

function number(value: string): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n < 100000 ? n : undefined;
}

/** Does a podcast:socialInteract list say "disabled" (the publisher's no to comments)? */
const commentsDisabled = (els: Element[]): boolean => els.some((el) => attr(el, 'protocol').toLowerCase() === 'disabled');

/**
 * The episode's own podcast:socialInteract. `thread`: the uri of its Nostr comment thread
 * (protocol "nostr", the lowest priority number first); only the episode's own, as a show-wide
 * thread is not about it. `off`: the publisher turned comments off (protocol "disabled") for this
 * episode. The whole show's no is on the show (show.commentsOff), not copied to each episode.
 */
function socialInteract(item: Element): { thread?: string; off: boolean } {
  const own = children(item, 'podcast', 'socialInteract');
  const off = commentsDisabled(own);
  const order = (el: Element) => { const n = Number(attr(el, 'priority')); return Number.isFinite(n) && attr(el, 'priority') !== '' ? n : Infinity; };
  const uri = own
    .filter((el) => attr(el, 'protocol').toLowerCase() === 'nostr' && attr(el, 'uri'))
    .sort((a, b) => order(a) - order(b))
    .map((el) => attr(el, 'uri'))[0];
  return { off, ...(uri && uri.length <= 500 && !off ? { thread: uri } : {}) };
}

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)(\?|$)/i;

function parseItem(item: Element, show: Show, base: string): Episode | null {
  const enclosureEl = child(item, '', 'enclosure');
  const enclosureUrl = safeUrl(attr(enclosureEl, 'url'), base);
  if (!enclosureUrl) return null;
  const type = attr(enclosureEl, 'type').toLowerCase();
  const guid = text(child(item, '', 'guid')).slice(0, MAX_GUID) || enclosureUrl;
  const given = (text(child(item, '', 'title')) || text(child(item, 'itunes', 'title'))).slice(0, MAX_TITLE);
  const title = given || UNTITLED_EPISODE;
  const date = Date.parse(text(child(item, '', 'pubDate')));
  const notes = text(child(item, 'content', 'encoded')) || text(child(item, '', 'description')) || text(child(item, 'itunes', 'summary'));
  const episode: Episode = {
    id: `${show.key}\u0001${guid}`,
    showKey: show.key,
    guid,
    title,
    ...untitledFlag(given),
    description: plainText(notes),
    pubDate: Number.isFinite(date) ? date : 0,
    duration: parseDuration(text(child(item, 'itunes', 'duration'))),
    enclosure: { url: enclosureUrl, type, length: Number(attr(enclosureEl, 'length')) || 0 },
    image: image(item, base) || show.image,
    link: linkOf(item, base),
    transcripts: transcripts(item, base),
    isVideo: type.startsWith('video/') || (!type && VIDEO_EXT.test(enclosureUrl)),
  };
  const chapters = safeUrl(attr(child(item, 'podcast', 'chapters'), 'url'), base);
  if (chapters) episode.chaptersUrl = chapters;
  const value = lightningValue(item, true);
  if (value) episode.value = value;
  const season = number(text(child(item, 'itunes', 'season')) || attr(child(item, 'podcast', 'season'), 'number') || text(child(item, 'podcast', 'season')));
  const ep = number(text(child(item, 'itunes', 'episode')) || text(child(item, 'podcast', 'episode')));
  if (season !== undefined) episode.season = season;
  if (ep !== undefined) episode.episode = ep;
  const social = socialInteract(item);
  if (social.thread) episode.nostrThread = social.thread;
  if (social.off) episode.commentsOff = true;
  return episode;
}

export interface ParsedFeed {
  show: Show;
  episodes: Episode[];
  /**
   * The guids of every episode whose own podcast:socialInteract says no, from every item in the
   * feed as it came (scanOptOuts), not only the MAX_EPISODES kept in `episodes`: a no is honoured
   * whether or not the episode is shown, playable or repeated.
   */
  deniedItems?: string[];
}

/** Parse a feed. `feedUrl` is the address it was subscribed by (the show's key). */
export function parseFeed(xml: string, feedUrl: string): ParsedFeed {
  // The publisher's no's first, from the whole feed as it came (see scanOptOuts).
  const optOuts = scanOptOuts(xml);
  const doc = parseXml(trimFeed(xml));
  const channel = doc.querySelector('channel') ?? doc.getElementsByTagName('channel')[0];
  if (!channel) throw new FeedError('That is not a podcast feed');
  const show: Show = {
    key: feedUrl,
    feedUrl,
    title: text(child(channel, '', 'title')).slice(0, MAX_TITLE) || 'Untitled podcast',
    author: (text(child(channel, 'itunes', 'author')) || text(child(channel, '', 'managingEditor')) || text(child(child(channel, 'itunes', 'owner'), 'itunes', 'name'))).slice(0, MAX_TITLE),
    image: image(channel, feedUrl),
    description: plainText(text(child(channel, '', 'description')) || text(child(channel, 'itunes', 'summary')), 2000),
    link: linkOf(channel, feedUrl),
  };
  const guid = text(child(channel, 'podcast', 'guid'));
  if (guid) show.podcastGuid = guid;
  const medium = text(child(channel, 'podcast', 'medium')).toLowerCase();
  if (medium) show.medium = medium;
  const value = lightningValue(channel);
  if (value) show.value = value;
  const seen = new Set<string>();
  if (commentsDisabled(children(channel, 'podcast', 'socialInteract')) || optOuts.show) show.commentsOff = true;
  const episodes = children(channel, '', 'item')
    .map((item) => parseItem(item, show, feedUrl))
    .filter((e): e is Episode => {
      if (!e || seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .sort((a, b) => b.pubDate - a.pubDate)
    .slice(0, MAX_EPISODES);
  // Every episode's no, from the scan, and any the parser read that the scan's tag reading didn't.
  const deniedItems = [...new Set([...optOuts.items, ...episodes.filter((e) => e.commentsOff).map((e) => e.guid)])];
  return { show, episodes, deniedItems };
}
