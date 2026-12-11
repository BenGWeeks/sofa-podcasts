/**
 * RSS 2.0 podcast feeds, with the iTunes tags and the Podcasting 2.0 namespace
 * (podcast:guid, podcast:value, podcast:chapters, podcast:transcript, podcast:medium).
 */
import { UNTITLED_EPISODE, untitledFlag } from '../../../shared/api.ts';
import type { Episode, Show, TranscriptLink } from '../types.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../value.ts';
import { namedPodcast } from './strict.ts';
import { attr, child, children, isNamed, parseXml, plainText, safeUrl, text, UNDECLARED_NS } from './xml.ts';
import { itemKey } from '../nostr-local.ts';

export class FeedError extends Error {}
/** A feed too big to read even in part (trimFeed can't cut it at whole episodes). */
export class FeedTooBig extends FeedError {}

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

/** In what a cut dropped, something that may be a podcast:socialInteract (any prefix, any case). */
const MAY_SAY_NO = /socialinteract/i;

/**
 * A feed cut down to MAX_FEED_CHARS, at whole episodes. Shows with thousands of episodes have
 * feeds of 10 MB and more; only the newest episodes are kept anyway. Those come first in nearly
 * every feed, but if the dates say they are last, the end is kept instead.
 * `channelCut`: some of the show's own details were dropped too (between the episodes dropped, or
 * a long tail), and one may have been a socialInteract: the show's own no may be in what wasn't read.
 */
export function cutFeed(xml: string, max = MAX_FEED_CHARS): { xml: string; channelCut: boolean } {
  if (xml.length <= max) return { xml, channelCut: false };
  const { starts, ends } = itemTags(xml);
  const first = starts[0] ?? -1, close = ends.at(-1) ?? -1, end = close + '</item>'.length;
  if (first < 0 || first > max || close < first) throw new FeedTooBig('That feed is too big');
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
  if (room <= 0 || from === undefined || to === undefined) throw new FeedTooBig('That feed is too big');
  // The text dropped between [a, b) that is not inside an episode: the show's own, if anything.
  const outsideEpisodes = (a: number, b: number): boolean => {
    let at = a, j = 0;
    for (const s of starts) {
      if (s < at) continue;
      if (s >= b) break;
      if (MAY_SAY_NO.test(xml.slice(at, s))) return true;
      while (j < ends.length && ends[j]! < s) j++;
      if (j === ends.length) return MAY_SAY_NO.test(xml.slice(s, b)); // never closed: counted as the show's
      at = ends[j]! + '</item>'.length;
    }
    return at < b && MAY_SAY_NO.test(xml.slice(at, b));
  };
  const channelCut = (tail !== after && MAY_SAY_NO.test(after)) || (newestLast ? outsideEpisodes(first, from) : outsideEpisodes(to, end));
  return { xml: xml.slice(0, first) + xml.slice(from, to) + tail, channelCut };
}

/** cutFeed's text alone. */
export function trimFeed(xml: string, max = MAX_FEED_CHARS): string {
  return cutFeed(xml, max).xml;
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

/** An item's (or live item's) enclosure address, if it has a usable one. */
const enclosureOf = (item: Element, base: string): string | undefined => safeUrl(attr(child(item, '', 'enclosure'), 'url'), base);

/**
 * How a feed is being read. `recovered`: it wasn't well-formed XML, so it was read as HTML (parseXml),
 * which loses namespaces and nests whatever follows a self-closed tag inside it. Then a no is
 * looked for the cautious way: any prefix, anywhere in its item.
 */
interface Reading {
  base: string;
  recovered: boolean;
  /** The nearest <item> or <liveItem> an element is in (holders). */
  holderOf: (el: Element) => Element | null;
}

/** `local` with any prefix or none ("pc:socialinteract", "socialinteract"), as HTML reads names. */
const anyPrefix = (el: Element, local: string): boolean => {
  const name = (el.localName || el.nodeName).toLowerCase();
  return name === local || (name.endsWith(`:${local}`) && name.indexOf(':') === name.length - local.length - 1);
};

/** A prefix the feed used without declaring it, given a namespace by the XML retry (xml.ts, declareMissingPrefixes). */
const undeclared = (el: Element): boolean => (el.namespaceURI ?? '').startsWith(UNDECLARED_NS);

/**
 * podcast:`name`, or, read the cautious way, by its name alone under any prefix: recovered (HTML
 * has no namespaces), or under a prefix the feed never declared ("pc:socialInteract" with no
 * xmlns:pc, which the XML retry binds to urn:undeclared:pc). The no's, live items and the show's guid.
 */
const isPodcast = (el: Element, name: string, recovered: boolean): boolean =>
  isNamed(el, 'podcast', name) || ((recovered || undeclared(el)) && anyPrefix(el, name.toLowerCase()));

/** A podcast:socialInteract (isPodcast). */
const isSocialInteract = (el: Element, recovered: boolean): boolean => isPodcast(el, 'socialInteract', recovered);

/**
 * For each element under `channel`: the nearest <item> or podcast <liveItem> it is in, or null.
 * Remembered as it goes, so even a feed nested thousands deep (as a broken one recovered may be)
 * is walked once.
 */
function holders(channel: Element, recovered: boolean): (el: Element) => Element | null {
  const known = new Map<Element, Element | null>();
  const isHolder = (el: Element) => isNamed(el, '', 'item') || isPodcast(el, 'liveItem', recovered);
  return (el) => {
    const path: Element[] = [];
    let found: Element | null = null;
    for (let p = el.parentElement; p && p !== channel; p = p.parentElement) {
      if (known.has(p)) { found = known.get(p)!; break; }
      if (isHolder(p)) { found = p; break; }
      path.push(p);
    }
    for (const p of path) known.set(p, found);
    return found;
  };
}

/** An item's own element named `name` (no prefix): its child; recovered, the first anywhere in it (not in an item nested in it). */
function own(item: Element, name: string, how: Reading): Element | undefined {
  const direct = child(item, '', name);
  if (direct || !how.recovered) return direct;
  for (const el of Array.from(item.getElementsByTagName(name))) if (how.holderOf(el) === item) return el;
  return undefined;
}

/** CDATA as HTML reads it: a comment, "[CDATA[...]]". */
const CDATA_COMMENT = /^\[CDATA\[([\s\S]*)\]\]$/;

/**
 * An element's text (trimmed). Recovered, CDATA in it counts too (HTML reads it as a comment).
 * Walked without recursion: a recovered feed can nest thousands deep.
 */
function readText(el: Element | undefined, how: Reading): string {
  if (!el || !how.recovered) return text(el);
  let out = '';
  const stack: Node[] = [el];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeType === 3) out += node.nodeValue ?? '';
    else if (node.nodeType === 8) out += CDATA_COMMENT.exec(node.nodeValue ?? '')?.[1] ?? '';
    else for (let c = node.lastChild; c; c = c.previousSibling) stack.push(c);
  }
  return out.trim();
}

/**
 * The show's own element of this name, as podcast:`name`: its direct child; recovered, the first
 * anywhere in the channel under any prefix that isn't in an item or live item (a podcast:guid
 * after a self-closed itunes:image is nested in it).
 */
function showOwn(channel: Element, name: string, how: Reading): Element | undefined {
  const local = name.toLowerCase();
  const direct = Array.from(channel.children).find((c) => isNamed(c, 'podcast', name) || (undeclared(c) && anyPrefix(c, local)));
  if (direct || !how.recovered) return direct;
  for (const el of Array.from(channel.getElementsByTagName('*'))) {
    const n = (el.localName || el.nodeName).toLowerCase();
    if (n.endsWith(`:${local}`) && anyPrefix(el, local) && how.holderOf(el) === null) return el;
  }
  return undefined;
}

/**
 * The one rule for an episode's id: its guid, else its enclosure's address ('' if it has neither).
 * Recovered, wherever in the item they are (a guid after a self-closed enclosure is nested in it),
 * a CDATA guid included.
 */
function episodeGuid(item: Element, how: Reading): string {
  const guid = readText(own(item, 'guid', how), how).slice(0, MAX_GUID);
  return guid || safeUrl(attr(own(item, 'enclosure', how), 'url'), how.base) || '';
}

function parseItem(item: Element, show: Show, how: Reading): Episode | null {
  const base = how.base;
  const enclosureEl = child(item, '', 'enclosure');
  const enclosureUrl = enclosureOf(item, base);
  if (!enclosureUrl) return null;
  const type = attr(enclosureEl, 'type').toLowerCase();
  const guid = episodeGuid(item, how);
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
   * The ids (episodeGuid) of every <item> and <podcast:liveItem> whose own podcast:socialInteract
   * says no: all of them, before repeats are merged, those with nothing to play are dropped, or
   * the list is cut to MAX_EPISODES. A no is honoured whether or not the episode is shown.
   */
  deniedItems?: string[];
  /**
   * The feed as it came was past MAX_FEED_CHARS, so it was cut (cutFeed) and some of it was never
   * read: a no may be in what wasn't. Not a no: unchecked. The episodes kept were read whole, so
   * theirs can be checked; any other's can't, and, with `channel` (some of the show's own details
   * were dropped too, cutFeed's channelCut), neither can the whole show's. A read like this can
   * add a no but never lift one: only a read of the whole feed can.
   */
  oversized?: { channel: boolean };
}

/** Parse a feed. `feedUrl` is the address it was subscribed by (the show's key). */
export function parseFeed(xml: string, feedUrl: string): ParsedFeed {
  // A feed too big to cut at all throws FeedTooBig (see Library).
  const cut = cutFeed(xml);
  const doc = parseXml(cut.xml);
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
  const recovered = doc.contentType === 'text/html';
  const how: Reading = { base: feedUrl, recovered, holderOf: holders(channel, recovered) };
  const guid = readText(showOwn(channel, 'guid', how), how);
  if (guid) show.podcastGuid = guid;
  const medium = text(child(channel, 'podcast', 'medium')).toLowerCase();
  if (medium) show.medium = medium;
  const value = lightningValue(channel);
  if (value) show.value = value;
  // The publisher's no's, read so that a feed the XML reader had to recover (a bare "&", say,
  // which can leave a later tag nested inside a self-closed <enclosure/>) loses none: every
  // podcast:socialInteract under the channel counts for the nearest item or live item it is in
  // (by the same id the episodes get, episodeGuid), and one in neither is the whole show's.
  // Before repeats are merged, those with nothing to play are dropped, or the list is cut.
  const denied = new Map<string, string>(); // itemKey -> the id as the feed has it
  for (const el of Array.from(channel.getElementsByTagName('*'))) {
    if (!isSocialInteract(el, recovered) || attr(el, 'protocol').toLowerCase() !== 'disabled') continue;
    const holder = how.holderOf(el);
    if (!holder) { show.commentsOff = true; continue; }
    const guid = episodeGuid(holder, how);
    if (guid) denied.set(itemKey(guid), guid);
  }
  if (commentsDisabled(children(channel, 'podcast', 'socialInteract'))) show.commentsOff = true;
  const items = children(channel, '', 'item');
  const seen = new Set<string>();
  const episodes = items
    .map((item) => parseItem(item, show, how))
    .filter((e): e is Episode => {
      if (!e || seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .sort((a, b) => b.pubDate - a.pubDate)
    .slice(0, MAX_EPISODES);
  // A repeat (or a live item) that says no makes the kept episode say no too, compared as Home
  // compares episode ids (itemKey: a UUID in any case): its comments aren't asked for.
  for (const e of episodes) if (denied.has(itemKey(e.guid)) && !e.commentsOff) { e.commentsOff = true; delete e.nostrThread; }
  return { show, episodes, deniedItems: [...denied.values()], ...(xml.length > MAX_FEED_CHARS ? { oversized: { channel: cut.channelCut } } : {}) };
}
