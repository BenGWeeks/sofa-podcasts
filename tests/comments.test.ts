/**
 * Comments from Nostr (read-only). Every relay here is a fake: a RelayReader that answers from a
 * list, or a FakeSocket handed to SocketReader. WebSocket itself is stubbed to fail the test if
 * anything tries to open one: nothing here reaches a relay.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import type { Filter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { digest } from '../src/lib/digest.ts';
import { Comments, ENABLED_KEY, FALLBACK_RELAYS, LISTED_KEY, PUBLISHER_OFF_KEY, RETRY_AFTER_MS, SHOW_KEY, UNCHECKED_KEY, commentTarget, readRelays, type CommentsStorage } from '../src/lib/comments.svelte.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { Library } from '../src/lib/library/library.svelte.ts';
import { FeedTooBig, parseFeed } from '../src/lib/feed/parse.ts';
import type { KV } from '../src/lib/kv.ts';
import {
  MAX_COMMENTS, MAX_EVENTS_PER_RELAY, MAX_NAME, MAX_TEXT, SocketReader, abortError, commentFilters, fetchComments, isCommentOn,
  parseProfile, plainComment, plainName, rootNoteId, safePicture, statedSats, toComment,
  type CommentTarget, type QueryOptions, type QueryResult, type RelayReader,
} from '../src/lib/nostr/comments.ts';
import type { Episode, Show } from '../src/lib/types.ts';

/** Counts how often the feed parser lists the channel's podcast:socialInteract (should be once a feed). */
const scans = vi.hoisted(() => ({ channel: 0 }));
vi.mock('../src/lib/feed/xml.ts', async (original) => {
  const xml = await original<typeof import('../src/lib/feed/xml.ts')>();
  return { ...xml, children: (el: Element | null | undefined, prefix: Parameters<typeof xml.children>[1], name: string) => {
    if (el?.localName === 'channel' && name === 'socialInteract') scans.channel++;
    return xml.children(el, prefix, name);
  } };
});
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => KV }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
/** The screens' store: swapped per test (see useStore). */
const current = vi.hoisted(() => ({ store: null as unknown as object }));
vi.mock('../src/ui/comments.ts', () => ({
  comments: new Proxy({}, { get: (_, key) => { const store = current.store as Record<PropertyKey, unknown>; const v = store[key]; return typeof v === 'function' ? v.bind(store) : v; } }),
}));

const GUID = 'd98d189b-dc7b-45b1-8720-d4b98690f31f';
const SHOW_GUID = 'c90e609a-df1e-596a-bd5e-57bcc8aad6cc';
const OTHER_SHOW = 'podcast:guid:99999999-9999-4999-8999-999999999999';
const ITEM = `podcast:item:guid:${GUID}`;
const FEED = `podcast:guid:${SHOW_GUID}`;
const NOW = Math.floor(Date.now() / 1000);
const alice = generateSecretKey(), bob = generateSecretKey();
const ROOT = 'b'.repeat(64);

/** localStorage, in memory: two stores sharing one are two tabs. */
class MemoryStorage implements CommentsStorage {
  map = new Map<string, string>();
  #keys: string[] | null = null;
  get length() { return this.map.size; }
  key(i: number) { return (this.#keys ??= [...this.map.keys()])[i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); this.#keys = null; }
  removeItem(k: string) { this.map.delete(k); this.#keys = null; }
}
/** A kind 1 note about this episode of this show (both ids, as podcast apps post them). */
const about = [['i', ITEM], ['i', FEED]];
const sign = (key: Uint8Array, kind: number, tags: string[][], content: string, created_at = NOW - 60): Event =>
  finalizeEvent({ kind, tags, content, created_at }, key);
/** The comments only, from a complete answer. */
const fetchList = async (...args: Parameters<typeof fetchComments>) => (await fetchComments(...args)).comments;
const settle = async (times = 6) => { for (let i = 0; i < times; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); } };

/** A relay that answers everything with all it has, as a careless or hostile one might. */
class FakeReader implements RelayReader {
  asked: { relays: string[]; filters: Filter[]; options: QueryOptions }[] = [];
  events: Event[];
  fail: boolean;
  /** No relay finished: what came is all there is, for now. */
  partial = false;
  constructor(events: Event[] = [], fail = false) { this.events = events; this.fail = fail; }
  async query(relays: string[], filters: Filter[], options: QueryOptions): Promise<QueryResult> {
    this.asked.push({ relays, filters, options });
    if (this.fail) throw new Error('No relay answered');
    const events = filters.some((f) => f.kinds?.includes(0)) ? this.events.filter((e) => e.kind === 0) : this.events.filter((e) => e.kind !== 0);
    return { events, complete: !this.partial };
  }
}

/** A relay that answers only when told to; aborting rejects at once, as SocketReader does. */
class HeldReader implements RelayReader {
  calls: { filters: Filter[]; signal?: AbortSignal; answer: (events: Event[], complete?: boolean) => void }[] = [];
  query(_relays: string[], filters: Filter[], { signal }: QueryOptions): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      this.calls.push({ filters, signal, answer: (events, complete = true) => resolve({ events, complete }) });
      signal?.addEventListener('abort', () => reject(abortError(signal)), { once: true });
    });
  }
}

/** A WebSocket stand-in for SocketReader. */
class FakeSocket {
  static all: FakeSocket[] = [];
  url: string;
  readyState = 0;
  sent: unknown[][] = [];
  closed = false;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; FakeSocket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.({}); }
  send(raw: string) { this.sent.push(JSON.parse(raw) as unknown[]); }
  close() { this.closed = true; this.readyState = 3; }
  get sub() { return this.sent[0]![1] as string; }
  emit(msg: unknown) { this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) }); }
}
const socketReader = () => new SocketReader(FakeSocket as unknown as typeof WebSocket);

const target: CommentTarget = { ids: [ITEM], showIds: [FEED] };
const SHOW = { key: 'https://example.com/feed.xml', feedUrl: 'https://example.com/feed.xml', title: 'The Example Hour', author: '', image: '', description: '', link: 'https://example.com/', podcastGuid: SHOW_GUID } as Show;
const ep = (guid = GUID, extra: Partial<Episode> = {}, show = SHOW): Episode => ({ id: `${show.key}\u0001${guid}`, showKey: show.key, guid, title: 'Episode 7', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://cdn.example.com/7.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, ...extra });

beforeAll(() => {
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('a test tried to reach a relay'); }));
});
beforeEach(() => { FakeSocket.all = []; });

describe('which events count (only this episode)', () => {
  it('takes kind 1 notes and kind 1111 comments that carry the episode id and the show id', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['k', 'podcast:item:guid'], ['i', FEED], ['k', 'podcast:guid']], 'Great episode'), target, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['i', ITEM], ['k', 'podcast:item:guid'], ['i', FEED]], 'Loved it'), target, NOW)).toBe(true);
    // A reply to a comment keeps the root I, not the lowercase i.
    expect(isCommentOn(sign(bob, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['I', FEED], ['e', 'a'.repeat(64)], ['k', '1111']], 'Agreed'), target, NOW)).toBe(true);
  });

  it('the episode id alone is never enough, a UUID included: the show must be named', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM]], 'Which show?'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['I', ITEM], ['i', ITEM]], 'Which show?'), target, NOW)).toBe(false);
  });

  it('a UUID reused by two shows: each sees only notes naming it', () => {
    const otherShow: CommentTarget = { ids: [ITEM], showIds: [OTHER_SHOW] };
    const onA = sign(alice, 1, [['i', ITEM], ['i', FEED]], 'About show A'), onB = sign(bob, 1, [['i', ITEM], ['i', OTHER_SHOW]], 'About show B');
    expect([isCommentOn(onA, target, NOW), isCommentOn(onB, target, NOW)]).toEqual([true, false]);
    expect([isCommentOn(onA, otherShow, NOW), isCommentOn(onB, otherShow, NOW)]).toEqual([false, true]);
  });

  it('kind 1111: the root I must be this episode; another as root or parent rules it out', () => {
    const B = 'podcast:item:guid:11111111-2222-4333-8444-555555555555';
    expect(isCommentOn(sign(alice, 1111, [['I', B], ['i', ITEM], ['i', FEED]], 'Rooted in B'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['I', ITEM], ['i', B], ['I', FEED]], 'Parent in B'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['I', ITEM], ['I', B], ['I', FEED]], 'Two roots'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['i', ITEM], ['i', FEED]], 'No root'), target, NOW)).toBe(false);
  });

  it('leaves out other episodes, the show as a whole, and other kinds', () => {
    const other = 'podcast:item:guid:11111111-2222-3333-4444-555555555555';
    expect(isCommentOn(sign(alice, 1, [['i', other]], 'Other episode'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', FEED]], 'About the show'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['r', ITEM], ['t', ITEM]], 'Not an i tag'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', `${ITEM}x`], ['i', FEED]], 'Longer id'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM.toUpperCase()], ['i', FEED]], 'Not asked for'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['I', ITEM], ['I', FEED]], 'Uppercase I is NIP-22 only'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 7, about, '+'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 9735, about, ''), target, NOW)).toBe(false);
  });

  it('leaves out any note that names another show, even with this one', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', OTHER_SHOW]], 'Another show'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', FEED], ['i', OTHER_SHOW]], 'Both'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', FEED.toUpperCase().replace('PODCAST:GUID:', 'podcast:guid:')]], 'This show, upper case'), target, NOW)).toBe(true);
  });

  it('refuses forged, altered and future-dated events (more than five minutes ahead)', () => {
    const real = sign(alice, 1, about, 'Real');
    expect(isCommentOn({ ...real, content: 'Changed' }, target, NOW)).toBe(false);
    expect(isCommentOn({ ...real, pubkey: getPublicKey(bob) }, target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, about, 'Six minutes ahead', NOW + 360), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, about, 'Four minutes ahead', NOW + 240), target, NOW)).toBe(true);
  });

  it('replies to the root note follow NIP-10 (kind 1) and NIP-22 (kind 1111)', () => {
    const thread: CommentTarget = { ids: [], showIds: [FEED], rootId: ROOT };
    const yes = (tags: string[][], kind = 1) => isCommentOn(sign(alice, kind, tags, 'Reply'), thread, NOW);
    expect(yes([['e', ROOT, '', 'root']])).toBe(true);
    expect(yes([['e', 'c'.repeat(64), '', 'root'], ['e', ROOT, '', 'reply']])).toBe(true);
    expect(yes([['e', ROOT]])).toBe(true); // deprecated positional: the only e is the root
    expect(yes([['e', ROOT], ['e', 'c'.repeat(64)]])).toBe(true); // positional: first is the root
    expect(yes([['e', ROOT, '', 'mention']])).toBe(false);
    expect(yes([['e', 'c'.repeat(64), '', 'root'], ['e', ROOT, '', 'mention']])).toBe(false);
    expect(yes([['e', 'c'.repeat(64)], ['e', ROOT], ['e', 'd'.repeat(64)]])).toBe(false); // positional middle: a mention
    expect(yes([['E', ROOT], ['K', '1'], ['e', ROOT], ['k', '1']], 1111)).toBe(true);
    expect(yes([['E', 'c'.repeat(64)], ['e', ROOT], ['k', '1']], 1111)).toBe(false); // lowercase e is the parent, not the root
    expect(yes([['e', ROOT, '', 'root'], ['i', OTHER_SHOW]])).toBe(false); // a root reply naming another show
  });

  it('a root reused across episodes: a reply naming another episode of the show is not this one’s', () => {
    const full: CommentTarget = { ids: [ITEM], showIds: [FEED], rootId: ROOT };
    const b = 'podcast:item:guid:episode-b-of-this-show';
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', b], ['i', FEED]], 'About B'), full, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['E', ROOT], ['K', '1'], ['e', ROOT], ['k', '1'], ['i', b]], 'About B'), full, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', ITEM]], 'About A'), full, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root']], 'Plain reply'), full, NOW)).toBe(true);
  });

  it('this episode’s UUID in another case is still this episode; other guids must match exactly', () => {
    const full: CommentTarget = { ids: [ITEM], showIds: [FEED], rootId: ROOT };
    const upper = `podcast:item:guid:${GUID.toUpperCase()}`;
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', upper]], 'Same, in capitals'), full, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [['E', ROOT], ['K', '1'], ['e', ROOT], ['k', '1'], ['i', upper]], 'Same, in capitals'), full, NOW)).toBe(true);
    const rootOnly: CommentTarget = { ids: [], showIds: [], rootId: ROOT, localIds: [ITEM] };
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', upper]], 'Same, in capitals'), rootOnly, NOW)).toBe(true);
    // Not a UUID: case matters, as the feed wrote it.
    const named: CommentTarget = { ids: ['podcast:item:guid:Episode-ABC-001'], showIds: [FEED], rootId: ROOT };
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', 'podcast:item:guid:Episode-ABC-001']], 'Exact'), named, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', 'podcast:item:guid:episode-abc-001']], 'Other case'), named, NOW)).toBe(false);
  });

  it('asks the relays for the episode ids only: no author, no pubkey of the listener', () => {
    const filters = commentFilters({ ids: [ITEM], showIds: [FEED], rootId: ROOT });
    expect(filters).toEqual([
      { kinds: [1, 1111], '#i': [ITEM], limit: MAX_COMMENTS },
      { kinds: [1111], '#I': [ITEM], limit: MAX_COMMENTS },
      { kinds: [1], '#e': [ROOT], limit: MAX_COMMENTS },
      { kinds: [1111], '#E': [ROOT], limit: MAX_COMMENTS },
    ]);
    for (const f of filters) expect(f.authors).toBeUndefined();
  });
});

describe('building the target from an episode', () => {
  it('a UUID guid, as written and in lower case, with the show id', () => {
    expect(commentTarget(ep(GUID), SHOW)).toEqual({ ids: [ITEM], showIds: [FEED] });
    expect(commentTarget(ep(GUID.toUpperCase()), SHOW)!.ids).toEqual([`podcast:item:guid:${GUID.toUpperCase()}`, ITEM]);
  });

  it('any other guid exactly as written, with no alias', () => {
    expect(commentTarget(ep('Episode-ABC-001'), SHOW)).toEqual({ ids: ['podcast:item:guid:Episode-ABC-001'], showIds: [FEED] });
    expect(commentTarget(ep('https://www.example.com/episodes/7'), SHOW)!.ids).toEqual(['podcast:item:guid:https://www.example.com/episodes/7']);
  });

  it('without a show guid the episode id is never asked, a UUID included', () => {
    const noGuid = { ...SHOW, podcastGuid: undefined } as Show;
    expect(commentTarget(ep(GUID), noGuid)).toBeNull();
  });

  it('without a show guid, a socialInteract root is still asked about, and only it', () => {
    const noGuid = { ...SHOW, podcastGuid: undefined } as Show;
    const target = commentTarget(ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` }), noGuid)!;
    // The episode's own ids are kept for matching only: they are in no filter.
    expect(target).toEqual({ ids: [], showIds: [], rootId: ROOT, localIds: [ITEM] });
    expect(commentFilters(target)).toEqual([
      { kinds: [1], '#e': [ROOT], limit: MAX_COMMENTS },
      { kinds: [1111], '#E': [ROOT], limit: MAX_COMMENTS },
    ]);
    // Replies to the root count; a note with the episode and show ids alone does not.
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root']], 'Reply'), target, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [['E', ROOT], ['K', '1'], ['e', ROOT], ['k', '1']], 'Reply'), target, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1, about, 'Not a reply'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'mention']], 'Mention'), target, NOW)).toBe(false);
    // A root reply that also names this episode counts; one naming another episode does not.
    const reply = [['E', ROOT], ['K', '1'], ['e', ROOT], ['k', '1']];
    const other = 'podcast:item:guid:another-episode';
    expect(isCommentOn(sign(alice, 1111, [...reply, ['i', ITEM], ['k', 'podcast:item:guid']], 'Same episode'), target, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [...reply, ['i', other]], 'Other episode'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1111, [['E', ROOT], ['K', '1'], ['I', other], ['e', ROOT], ['k', '1']], 'Other root'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', other]], 'Other episode'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['e', ROOT, '', 'root'], ['i', ITEM]], 'Same episode'), target, NOW)).toBe(true);
    // No episode id known at all: the root check alone decides.
    const bare = commentTarget({ ...ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` }), guid: '' }, noGuid)!;
    expect(bare.localIds).toBeUndefined();
    expect(isCommentOn(sign(alice, 1111, [...reply, ['i', other]], 'Any'), bare, NOW)).toBe(true);
  });

  it('asks nothing about a guid that may not be said in public', () => {
    // No guid: the app falls back to the audio address, which can carry a listener's token.
    expect(commentTarget(ep('https://cdn.example.com/7.mp3?token=abc123secret'), SHOW)).toBeNull();
    expect(commentTarget(ep('https://private.example.com/feed/u/8f3k2j9d0s8a7f6g5h4/7'), SHOW)).toBeNull();
  });

  it('adds the socialInteract root note', () => {
    const id = 'ab'.repeat(32);
    expect(commentTarget(ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(id)}` }), SHOW)!.rootId).toBe(id);
  });
});

describe('socialInteract', () => {
  const feed = (channel: string, items: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>${channel}${items}</channel></rss>`;
  const item = (title: string, extra = '') => `<item><title>${title}</title><guid>${title}-guid-0000</guid><enclosure url="https://example.com/${title}.mp3" type="audio/mpeg" length="1"/>${extra}</item>`;
  const parsed = (xml: string) => Object.fromEntries(parseFeed(xml, 'https://example.com/feed.xml').episodes.map((e) => [e.title, e]));

  it('reads the episode’s nostr root note, lowest priority number first', () => {
    const eps = parsed(feed('<podcast:socialInteract protocol="nostr" uri="nostr:note1channelwide" />', item('One', `
      <podcast:socialInteract protocol="activitypub" uri="https://example.social/@show/1" priority="1" />
      <podcast:socialInteract protocol="nostr" uri="nostr:second" priority="3" />
      <podcast:socialInteract protocol="Nostr" uri="nostr:first" priority="2" />`) + item('Two')));
    expect(eps.One!.nostrThread).toBe('nostr:first');
    expect(eps.Two!.nostrThread).toBeUndefined(); // the show-wide thread is not about any one episode
    expect(eps.One!.commentsOff).toBeUndefined();
  });

  it('protocol="disabled" turns comments off: an item for itself, the channel on the show only', () => {
    const one = parsed(feed('', item('One', '<podcast:socialInteract protocol="disabled" />') + item('Two')));
    expect(one.One!.commentsOff).toBe(true);
    expect(one.Two!.commentsOff).toBeUndefined();
    // The channel's no is on the show, not copied to each episode (an old copy can't bring it back).
    const all = parsed(feed('<podcast:socialInteract protocol="disabled" />', item('One') + item('Two', '<podcast:socialInteract protocol="nostr" uri="nostr:own" />')));
    expect(all.One!.commentsOff).toBeUndefined();
    expect(all.Two!.commentsOff).toBeUndefined();
    expect(all.Two!.nostrThread).toBe('nostr:own');
    const xml = (channel: string) => feed(channel, item('One'));
    expect(parseFeed(xml('<podcast:socialInteract protocol="disabled" />'), 'https://example.com/feed.xml').show.commentsOff).toBe(true);
    expect(parseFeed(xml(''), 'https://example.com/feed.xml').show.commentsOff).toBeUndefined();
  });

  it('a 500-episode feed: the show-wide setting is read once, not once an episode', () => {
    const many = Array.from({ length: 500 }, (_, i) => item(`E${i}`)).join('');
    scans.channel = 0;
    const read = parseFeed(feed('<podcast:socialInteract protocol="disabled" />', many), 'https://example.com/feed.xml');
    expect(scans.channel).toBe(1);
    expect(read.show.commentsOff).toBe(true);
    expect(read.episodes.length).toBeGreaterThan(0);
  });

  it('finds the event id in the usual forms of uri', () => {
    const id = 'cd'.repeat(32);
    const note = nip19.noteEncode(id), nevent = nip19.neventEncode({ id, relays: ['wss://relay.example.com'] });
    for (const uri of [`nostr:${note}`, note, `nostr:${nevent}`, nevent, `https://njump.me/${nevent}`, `https://primal.net/e/${note}`, id, id.toUpperCase()]) expect(rootNoteId(uri), uri).toBe(id);
    for (const uri of [undefined, '', 'nostr:npub1abc', 'https://example.social/@show/1', 'note1notreallyacodeatallhere', `nostr:${nip19.npubEncode(id)}`]) expect(rootNoteId(uri), String(uri)).toBeUndefined();
  });
});

describe('boost amounts the event states', () => {
  const said = (content: string, tags: string[][] = []) => statedSats({ content, tags });
  it('reads Fountain-style and Sofa-style boost notes', () => {
    expect(said('Boosted “Episode 7” from The Example Hour with 1,000 sats\n\n“Great show”')).toBe(1000);
    expect(said('⚡ 2100 sats boost! Loved it')).toBe(2100);
    expect(said('I just boosted 21k sats to this episode')).toBe(21000);
    expect(said('Streamed 50 sats')).toBe(50);
    expect(said('Great episode! 1 sat', [['t', 'boostagram']])).toBe(1);
  });

  it('takes an amount tag in millisats', () => {
    expect(said('Nice', [['amount', '5000000']])).toBe(5000);
    expect(said('Nice', [['amount', '999']])).toBeUndefined();
    expect(said('Nice', [['amount', 'lots']])).toBeUndefined();
  });

  it('is not fooled by numbers that are not a boost', () => {
    expect(said('Episode 100 had 3 guests')).toBeUndefined();
    expect(said('Saving 1000 sats a day is a good habit')).toBeUndefined();
    expect(said('Boosted 999999999999 sats')).toBeUndefined();
    expect(said('Boosted with love')).toBeUndefined();
  });
});

describe('plain, short text', () => {
  it('keeps text as text: tags and links are only characters', () => {
    expect(plainComment('<img src=x onerror=alert(1)> see https://example.com')).toBe('<img src=x onerror=alert(1)> see https://example.com');
  });

  it('drops control and hidden characters, and shortens nostr codes', () => {
    expect(plainComment('a\u0000b\u0007c\u202Ed\u2066e\u200Bf\uFEFFg')).toBe('abcdefg');
    expect(plainComment(`hi nostr:${nip19.npubEncode(getPublicKey(alice))} there`)).toMatch(/^hi npub1[a-z0-9]{6}… there$/);
    expect(plainComment('one\r\n\r\n\r\n\r\ntwo')).toBe('one\n\ntwo');
  });

  it('caps the length and the lines', () => {
    const long = plainComment('x'.repeat(5000));
    expect([...long]).toHaveLength(MAX_TEXT);
    expect(long.endsWith('…')).toBe(true);
    expect(plainComment(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')).split('\n')).toHaveLength(10);
  });

  it('names are one short line; pictures are https only', () => {
    expect(plainName('  Alice\n\u202Eevil  ')).toBe('Alice evil');
    expect([...plainName('n'.repeat(200))]).toHaveLength(MAX_NAME);
    expect(plainName(42)).toBe('');
    expect(safePicture('https://images.example.com/a.png')).toBe('https://images.example.com/a.png');
    for (const bad of ['http://images.example.com/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://user:pw@example.com/a.png', '//example.com/a.png', `https://example.com/${'a'.repeat(2000)}`, 7]) expect(safePicture(bad), String(bad)).toBe('');
    // The header's rule (accountPicture): never the TV's own network, nor a name that spells out an address.
    for (const local of ['https://192.168.1.10/a.png', 'https://[::1]/a.png', 'https://router.lan/a.png', 'https://nas.local/a.png', 'https://localhost/a.png', 'https://10.0.0.1.nip.io/a.png']) expect(safePicture(local), local).toBe('');
  });

  it('reads a profile, plainly', () => {
    const p = sign(alice, 0, [], JSON.stringify({ name: 'alice', display_name: 'Alice\u0000 Example', picture: 'http://insecure.example.com/a.png' }));
    expect(parseProfile(p)).toEqual({ name: 'Alice Example', picture: '' });
    expect(parseProfile(sign(alice, 0, [], 'not json'))).toBeNull();
  });

  it('a note with nothing to say is left out, a bare boost is kept', () => {
    expect(toComment(sign(alice, 1, [['i', ITEM]], '  \u200B  '))).toBeNull();
    expect(toComment(sign(alice, 1, [['i', ITEM], ['amount', '21000']], ''))).toMatchObject({ text: '', sats: 21 });
  });
});

describe('the relay connection (SocketReader, on a fake socket)', () => {
  const filters = commentFilters(target);
  const ev = (n: number) => sign(alice, 1, about, `Comment ${n}`, NOW - n);

  it('sends one REQ with the filters only, and closes on EOSE', async () => {
    const answer = socketReader().query(['wss://a.example', 'wss://b.example'], filters, { maxWaitMs: 1000 });
    const [a, b] = FakeSocket.all;
    a!.open(); b!.open();
    expect(a!.sent[0]).toEqual(['REQ', a!.sub, ...filters]);
    a!.emit(['EVENT', a!.sub, ev(1)]);
    a!.emit(['EVENT', 'someone-else', ev(2)]);
    a!.emit(['EOSE', a!.sub]);
    b!.emit(['EOSE', b!.sub]);
    expect(await answer).toMatchObject({ complete: true });
    expect((await answer).events.map((e) => e.content)).toEqual(['Comment 1']);
    expect(a!.closed && b!.closed).toBe(true);
    expect(a!.sent.at(-1)).toEqual(['CLOSE', a!.sub]);
    expect(a!.sent.some((m) => m[0] === 'EVENT' || m[0] === 'AUTH')).toBe(false);
  });

  it('a flood: closes the relay at its event budget, and all of them at the size budget', async () => {
    const one = ev(1), raw = (sub: string) => JSON.stringify(['EVENT', sub, one]);
    const answer = socketReader().query(['wss://a.example'], filters, { maxWaitMs: 1000 });
    const [a] = FakeSocket.all;
    a!.open();
    for (let i = 0; i < 5000; i++) a!.emit(raw(a!.sub));
    expect(a!.closed).toBe(true);
    expect(await answer).toMatchObject({ complete: true });
    expect((await answer).events).toHaveLength(MAX_EVENTS_PER_RELAY);

    // Over the size budget before any relay finished: all closed, and a failure, not "none".
    const big = socketReader().query(['wss://b.example', 'wss://c.example'], filters, { maxWaitMs: 1000, maxChars: 50_000 });
    const [, b, c] = FakeSocket.all;
    b!.open(); c!.open();
    const parse = vi.spyOn(JSON, 'parse');
    let sent = 0;
    for (; sent < 1000 && !b!.closed; sent++) b!.emit(raw(b!.sub));
    expect(b!.closed && c!.closed).toBe(true);
    expect(sent).toBeLessThanOrEqual(Math.ceil(50_000 / raw(b!.sub).length));
    expect((await big).complete).toBe(false);
    // One message over the limit is dropped without being parsed.
    parse.mockClear();
    const huge = socketReader().query(['wss://d.example'], filters, { maxWaitMs: 1000 });
    const d = FakeSocket.all.at(-1)!;
    d.open();
    d.emit(JSON.stringify(['EVENT', d.sub, { ...one, content: 'x'.repeat(100_000) }]));
    expect(parse.mock.calls.some(([text]) => typeof text === 'string' && text.length > 64_000)).toBe(false);
    parse.mockRestore();
    d.emit(['EOSE', d.sub]);
    expect(await huge).toEqual({ events: [], complete: true });
  });

  it('binary or empty floods: closed, every message counted', async () => {
    const answer = socketReader().query(['wss://a.example', 'wss://b.example', 'wss://c.example'], filters, { maxWaitMs: 1000 });
    const [a, b, c] = FakeSocket.all;
    a!.open(); b!.open(); c!.open();
    a!.onmessage?.({ data: new ArrayBuffer(10_000_000) });
    expect(a!.closed).toBe(true);
    let empties = 0;
    for (; empties < 100_000 && !b!.closed; empties++) b!.emit('');
    expect(b!.closed).toBe(true);
    expect(empties).toBeLessThanOrEqual(MAX_EVENTS_PER_RELAY + 21);
    let junk = 0;
    for (; junk < 100_000 && !c!.closed; junk++) c!.emit(junk % 2 ? '{not json' : JSON.stringify(['NOTICE', 'hello']));
    expect(c!.closed).toBe(true);
    expect(junk).toBeLessThanOrEqual(MAX_EVENTS_PER_RELAY + 21);
    expect(await answer).toEqual({ events: [], complete: false });
  });

  it('refusal is a failure: every relay CLOSED, or only AUTH and NOTICE until the wait is over', async () => {
    const closed = socketReader().query(['wss://a.example', 'wss://b.example'], filters, { maxWaitMs: 1000 });
    for (const s of FakeSocket.all) { s.open(); s.emit(['CLOSED', s.sub, 'auth-required: sign in']); }
    expect(await closed).toEqual({ events: [], complete: false });
    vi.useFakeTimers();
    try {
      const chatty = socketReader().query(['wss://c.example'], filters, { maxWaitMs: 500 });
      const c = FakeSocket.all.at(-1)!;
      c.open();
      c.emit(['AUTH', 'challenge']);
      c.emit(['NOTICE', 'rate limited']);
      await vi.advanceTimersByTimeAsync(501);
      expect(await chatty).toEqual({ events: [], complete: false });
      expect(c.sent.map((m) => m[0])).toEqual(['REQ', 'CLOSE']); // never AUTH
    } finally {
      vi.useRealTimers();
    }
  });

  it('abort closes every connection at once', async () => {
    const stop = new AbortController();
    const answer = socketReader().query(['wss://a.example', 'wss://b.example'], filters, { maxWaitMs: 60_000, signal: stop.signal });
    FakeSocket.all[0]!.open();
    stop.abort();
    await expect(answer).rejects.toThrow();
    expect(FakeSocket.all.every((s) => s.closed)).toBe(true);
  });

  it('no relay answering is a failure; one that never finishes is cut off at the wait, incomplete', async () => {
    vi.useFakeTimers();
    try {
      const none = socketReader().query(['wss://a.example'], filters, { maxWaitMs: 500 });
      FakeSocket.all[0]!.onerror?.({});
      await expect(none).rejects.toThrow('No relay answered');
      const slow = socketReader().query(['wss://b.example'], filters, { maxWaitMs: 500 });
      const b = FakeSocket.all.at(-1)!;
      b.open();
      b.emit(['EVENT', b.sub, ev(1)]);
      await vi.advanceTimersByTimeAsync(501);
      // What came is kept, marked incomplete: never taken as the whole answer.
      const result = await slow;
      expect(result.complete).toBe(false);
      expect(result.events.map((e) => e.content)).toEqual(['Comment 1']);
      expect(b.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('fetching', () => {
  it('keeps only this episode’s comments, newest first, with names', async () => {
    const reader = new FakeReader([
      sign(alice, 1, about, 'First', NOW - 300),
      sign(bob, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['i', ITEM], ['k', 'podcast:item:guid'], ['i', FEED]], 'Second', NOW - 100),
      sign(bob, 1, [['i', 'podcast:item:guid:another']], 'Not this one', NOW - 50),
      sign(alice, 0, [], JSON.stringify({ name: 'Alice', picture: 'https://images.example.com/alice.png' }), NOW - 1000),
    ]);
    const list = await fetchList(target, { relays: ['wss://relay.example.com'], reader, now: NOW });
    expect(list.map((c) => c.text)).toEqual(['Second', 'First']);
    expect(list[1]!.author).toEqual({ name: 'Alice', picture: 'https://images.example.com/alice.png' });
    expect(list[0]!.author.name).toMatch(/^npub1.{5}…/); // no profile: a short key
    // Profiles are asked for the commenters only.
    expect(reader.asked[1]!.filters).toEqual([{ kinds: [0], authors: [getPublicKey(bob), getPublicKey(alice)], limit: 4 }]);
  });

  it('your own comments show your account as the TV knows it; your key is never in a profile question, and profiles are asked of your relays only', async () => {
    const me = getPublicKey(alice);
    const reader = new FakeReader([
      sign(alice, 1, about, 'Mine', NOW - 300),
      sign(bob, 1, about, 'Theirs', NOW - 100),
      sign(alice, 0, [], JSON.stringify({ name: 'Relay Alice' }), NOW - 1000),
    ]);
    const list = await fetchList(target, { relays: ['wss://relay.example.com', 'wss://relay.fountain.fm'], profileRelays: () => ['wss://relay.example.com'], reader, now: NOW, own: () => ({ pubkey: me, author: { name: 'Me, here', picture: '' } }) });
    expect(list.map((c) => [c.text, c.author.name])).toEqual([['Theirs', expect.stringMatching(/^npub1/)], ['Mine', 'Me, here']]);
    const profileQuestions = reader.asked.filter((q) => q.filters.some((f) => f.kinds?.includes(0)));
    expect(profileQuestions).toHaveLength(1);
    expect(profileQuestions[0]!.relays).toEqual(['wss://relay.example.com']);
    expect(JSON.stringify(profileQuestions[0]!.filters)).not.toContain(me);
  });

  it('signed in (and relays set) while the comments were being read: the profile question is put as things are then', async () => {
    const me = getPublicKey(alice);
    let signedIn = false;
    const reader = new FakeReader([sign(alice, 1, about, 'Mine'), sign(bob, 1, about, 'Theirs')]);
    const query = reader.query.bind(reader);
    // Signed in, with relays set, as the comments came.
    reader.query = (relays, filters, options) => { if (!filters.some((f) => f.kinds?.includes(0))) signedIn = true; return query(relays, filters, options); };
    const list = await fetchList(target, {
      relays: ['wss://fallback.example.com', 'wss://relay.fountain.fm'], reader, now: NOW,
      profileRelays: () => (signedIn ? ['wss://mine.example.com'] : ['wss://fallback.example.com']),
      own: () => (signedIn ? { pubkey: me, author: { name: 'Me', picture: '' } } : null),
    });
    const profiles = reader.asked.filter((q) => q.filters.some((f) => f.kinds?.includes(0)));
    expect(profiles.map((q) => q.relays)).toEqual([['wss://mine.example.com']]);
    expect(JSON.stringify(profiles[0]!.filters)).not.toContain(me);
    expect(list.find((c) => c.text === 'Mine')!.author.name).toBe('Me');
  });

  it('a profile from the future is not believed', async () => {
    const reader = new FakeReader([
      sign(alice, 1, about, 'Hi'),
      sign(alice, 0, [], JSON.stringify({ name: 'Real Alice' }), NOW - 1000),
      sign(alice, 0, [], JSON.stringify({ name: 'Tomorrow Alice' }), NOW + 86_400),
    ]);
    const [c] = await fetchList(target, { relays: ['wss://relay.example.com'], reader, now: NOW });
    expect(c!.author.name).toBe('Real Alice');
  });

  it('shows at most 50, and each event once', async () => {
    const many = Array.from({ length: 80 }, (_, i) => sign(alice, 1, about, `Comment ${i}`, NOW - i));
    const list = await fetchList(target, { relays: ['wss://relay.example.com'], reader: new FakeReader([...many, ...many]), now: NOW });
    expect(list).toHaveLength(MAX_COMMENTS);
    expect(list[0]!.text).toBe('Comment 0');
    expect(new Set(list.map((c) => c.id)).size).toBe(MAX_COMMENTS);
  });

  it('a bad copy first does not hide the real one', async () => {
    const real = sign(alice, 1, about, 'The real one');
    const list = await fetchList(target, { relays: ['wss://relay.example.com'], reader: new FakeReader([{ ...real, content: 'Altered' }, real]), now: NOW });
    expect(list.map((c) => c.text)).toEqual(['The real one']);
  });

  it('a slow relay: checked comments that came are kept, as incomplete; none is a failure', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Came in time'), { ...sign(bob, 1, about, 'Forged'), sig: 'f'.repeat(128) }]);
    reader.partial = true;
    const result = await fetchComments(target, { relays: ['wss://relay.example.com'], reader, now: NOW });
    expect(result.complete).toBe(false);
    expect(result.comments.map((c) => c.text)).toEqual(['Came in time']);
    // Nothing checked came: a failure, never "no comments".
    const empty = new FakeReader([{ ...sign(bob, 1, about, 'Forged'), sig: 'f'.repeat(128) }]);
    empty.partial = true;
    await expect(fetchComments(target, { relays: ['wss://relay.example.com'], reader: empty, now: NOW })).rejects.toThrow('No relay finished');
    // A profile lookup that didn't finish: names not found aren't remembered as missing.
    const profiles = new Map();
    const quiet = new FakeReader([sign(alice, 1, about, 'Hi')]);
    const query = quiet.query.bind(quiet);
    quiet.query = async (relays, filters, options) => ({ ...(await query(relays, filters, options)), complete: !filters.some((f) => f.kinds?.includes(0)) });
    await fetchComments(target, { relays: ['wss://relay.example.com'], reader: quiet, profiles, now: NOW });
    expect(profiles.has(getPublicKey(alice))).toBe(false);
  });

  it('a profile from an unfinished profile answer is used this once, not kept for the session', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi'), sign(alice, 0, [], JSON.stringify({ name: 'Old Alice' }), NOW - 1000)]);
    const query = reader.query.bind(reader);
    let finished = false;
    reader.query = async (relays, filters, options) => ({ ...(await query(relays, filters, options)), complete: finished || !filters.some((f) => f.kinds?.includes(0)) });
    const profiles = new Map();
    const first = await fetchList(target, { relays: ['wss://relay.example.com'], reader, profiles, now: NOW });
    expect(first[0]!.author.name).toBe('Old Alice');
    expect(profiles.has(getPublicKey(alice))).toBe(false);
    // Asked again next time, and kept once a relay finishes.
    reader.events = [sign(alice, 1, about, 'Hi'), sign(alice, 0, [], JSON.stringify({ name: 'New Alice' }), NOW - 10)];
    finished = true;
    const second = await fetchList(target, { relays: ['wss://relay.example.com'], reader, profiles, now: NOW });
    expect(reader.asked.filter((a) => a.filters.some((f) => f.kinds?.includes(0)))).toHaveLength(2);
    expect(second[0]!.author.name).toBe('New Alice');
    expect(profiles.get(getPublicKey(alice))).toMatchObject({ name: 'New Alice' });
  });

  it('aborted after the comments came: the profiles are never asked for', async () => {
    const reader = new HeldReader(), stop = new AbortController();
    const answer = fetchComments(target, { relays: ['wss://relay.example.com'], reader, now: NOW, signal: stop.signal });
    await settle(1);
    stop.abort();
    reader.calls[0]!.answer([sign(alice, 1, about, 'Hi')]);
    await expect(answer).rejects.toThrow();
    await settle();
    expect(reader.calls).toHaveLength(1);
  });

  it('reads from the app’s wss relays, else two public ones, and Fountain’s either way', () => {
    expect(readRelays(['wss://relay.example.com', 'ws://insecure.example.com', 'https://example.com', 'nonsense', 'wss://relay.example.com'])).toEqual(['wss://relay.example.com', 'wss://relay.fountain.fm']);
    expect(readRelays([])).toEqual([...FALLBACK_RELAYS, 'wss://relay.fountain.fm']);
    expect(FALLBACK_RELAYS.length).toBeLessThanOrEqual(2);
    // Fountain's once, even if configured too; at most six configured ones besides.
    expect(readRelays(['wss://relay.fountain.fm', 'wss://a.example'])).toEqual(['wss://relay.fountain.fm', 'wss://a.example']);
    expect(readRelays(Array.from({ length: 9 }, (_, i) => `wss://r${i}.example`))).toHaveLength(7);
    // Read from only: the configured list itself (posting, status, the account) is left as it is.
    const configured = ['wss://relay.example.com'];
    readRelays(configured);
    expect(configured).toEqual(['wss://relay.example.com']);
  });
});

describe('the store: which shows, the switch, the cache, stopping', () => {
  let storage: MemoryStorage;
  const store = (reader: RelayReader, now = () => NOW * 1000, deadlineMs?: number, shared = storage) => {
    const c = new Comments({ storage: shared, relays: () => ['wss://relay.example.com'], reader, now, deadlineMs });
    c.markListed(SHOW.key, 'podcastindex');
    return c;
  };
  beforeEach(() => { storage = new MemoryStorage(); });

  it('is on by default, and remembers being switched off', () => {
    const c = store(new FakeReader());
    expect(c.enabled).toBe(true);
    c.setEnabled(false);
    expect(store(new FakeReader()).enabled).toBe(false);
    c.setEnabled(true);
    expect(store(new FakeReader()).enabled).toBe(true);
  });

  it('comments are read with Fountain’s relay too; profiles of your relays only, never with your own key', async () => {
    const me = getPublicKey(alice);
    const reader = new FakeReader([sign(alice, 1, about, 'Mine'), sign(bob, 1, about, 'Theirs')]);
    const c = new Comments({ storage, relays: () => ['wss://relay.example.com'], reader, own: () => ({ pubkey: me, author: { name: 'Me', picture: '' } }) });
    c.markListed(SHOW.key, 'podcastindex');
    c.open(ep(), SHOW);
    await settle();
    const [notes, profiles] = reader.asked;
    expect(notes!.relays).toEqual(['wss://relay.example.com', 'wss://relay.fountain.fm']);
    expect(profiles!.relays).toEqual(['wss://relay.example.com']);
    expect(profiles!.filters[0]!.authors).toEqual([getPublicKey(bob)]);
  });

  it('signed in with no relays set when the read began, relays and account set before the comments came: your key goes nowhere, the profiles to your relays', async () => {
    const me = getPublicKey(alice);
    let relays: string[] = [], signedIn = false;
    const reader = new FakeReader([sign(alice, 1, about, 'Mine'), sign(bob, 1, about, 'Theirs')]);
    const query = reader.query.bind(reader);
    reader.query = (r, filters, options) => { if (!filters.some((f) => f.kinds?.includes(0))) { signedIn = true; relays = ['wss://mine.example.com']; } return query(r, filters, options); };
    const c = new Comments({ storage, relays: () => relays, reader, own: () => (signedIn ? { pubkey: me, author: { name: 'Me', picture: '' } } : null) });
    c.markListed(SHOW.key, 'podcastindex');
    c.open(ep(), SHOW);
    await settle();
    const [notes, profiles] = reader.asked;
    expect(notes!.relays).toEqual([...FALLBACK_RELAYS, 'wss://relay.fountain.fm']);
    expect(profiles!.relays).toEqual(['wss://mine.example.com']);
    expect(profiles!.filters[0]!.authors).toEqual([getPublicKey(bob)]);
  });

  it('off: no request at all', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    const c = store(reader);
    c.setEnabled(false);
    expect(c.open(ep(), SHOW).state.status).toBe('off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('a show added by address (OPML, typed) is off: a paid feed’s token in its guid is never sent', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    const paid = { ...SHOW, key: 'https://members.example.com/feed/membertoken', feedUrl: 'https://members.example.com/feed/membertoken', podcastGuid: 'e1e2e3e4-0000-4000-8000-000000000001' } as Show;
    for (const guid of ['membertoken-episode-7', 'https://members.example.com/ep/7/membertoken', GUID]) {
      expect(c.open(ep(guid, {}, paid), paid).state.status).toBe('show-off');
    }
    await settle();
    expect(reader.asked).toHaveLength(0);
    expect(JSON.stringify(reader.asked)).not.toContain('membertoken');
    // Turned on for that show, on its page: then it is asked about (publicGuid still checks each id).
    c.setShowAllowed(paid.key, true);
    expect(c.open(ep(GUID, {}, paid), paid).state.status).toBe('loading');
    expect(c.open(ep('https://cdn.example.com/7.mp3?token=abc123secret', {}, paid), paid).state.status).toBe('unavailable');
    expect(storage.getItem(SHOW_KEY + paid.key)).toBe('true');
    expect(JSON.parse(storage.getItem(LISTED_KEY + SHOW.key)!)).toMatchObject({ from: 'podcastindex' });
    expect(storage.getItem(ENABLED_KEY)).toBeNull(); // never written by anything but the switch
  });

  it('the publisher’s no: nothing is asked', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    expect(c.open(ep(GUID, { commentsOff: true }), SHOW).state.status).toBe('publisher-off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('looks each episode up once per session', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    const c = store(reader);
    const first = c.open(ep(), SHOW);
    expect(first.state.status).toBe('loading');
    await settle();
    expect(first.state.status).toBe('ready');
    expect(first.state.comments.map((x) => x.text)).toEqual(['Hi']);
    const asked = reader.asked.length;
    expect(c.open(ep(), SHOW).state).toBe(first.state);
    expect(reader.asked).toHaveLength(asked);
    first.release();
    await settle();
    expect(c.open(ep(), SHOW).state).toBe(first.state); // finished lookups stay cached
  });

  it('a failure is quiet, and tried again a minute later', async () => {
    let now = NOW * 1000;
    const reader = new FakeReader([], true);
    const c = store(reader, () => now);
    const s = c.open(ep(), SHOW);
    await settle();
    expect(s.state.status).toBe('failed');
    expect(c.open(ep(), SHOW).state).toBe(s.state);
    expect(reader.asked).toHaveLength(1);
    now += RETRY_AFTER_MS + 1000;
    reader.fail = false;
    expect(c.open(ep(), SHOW).state.status).toBe('loading');
    expect(reader.asked).toHaveLength(2);
  });

  it('switching off mid-load stops it at once, and asks for no profiles', async () => {
    const reader = new HeldReader();
    const c = store(reader);
    const h = c.open(ep(), SHOW);
    await settle(1);
    expect(reader.calls).toHaveLength(1);
    c.setEnabled(false);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    reader.calls[0]!.answer([sign(alice, 1, about, 'Late')]);
    await settle();
    expect(reader.calls).toHaveLength(1);
    expect(h.state.status).toBe('loading'); // nobody is shown it: the section is gone
    c.setEnabled(true);
    expect(c.open(ep(), SHOW).state).not.toBe(h.state); // asked again afresh
  });

  it('the deadline stops it and says it failed', async () => {
    vi.useFakeTimers();
    try {
      const reader = new HeldReader();
      const c = store(reader, () => NOW * 1000, 1000);
      const h = c.open(ep(), SHOW);
      await vi.advanceTimersByTimeAsync(1001);
      expect(reader.calls[0]!.signal!.aborted).toBe(true);
      expect(h.state.status).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('two episodes in parallel: each has its own lookup, and closing one leaves the other', async () => {
    const reader = new HeldReader();
    const c = store(reader);
    const other = 'aaaaaaaa-0000-4000-8000-000000000000';
    const one = c.open(ep(), SHOW), two = c.open(ep(other), SHOW);
    await settle(1);
    expect(reader.calls).toHaveLength(2);
    one.release();
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(reader.calls[1]!.signal!.aborted).toBe(false);
    reader.calls[1]!.answer([sign(alice, 1, [['i', `podcast:item:guid:${other}`], ['i', FEED]], 'Second episode')]);
    await settle();
    reader.calls[2]?.answer([]);
    await settle();
    expect(two.state.status).toBe('ready');
    expect(two.state.comments.map((x) => x.text)).toEqual(['Second episode']);
  });

  it('a lookup still held by another screen goes on', async () => {
    const reader = new HeldReader();
    const c = store(reader);
    const dialog = c.open(ep(), SHOW), playing = c.open(ep(), SHOW);
    await settle(1);
    dialog.release();
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(false);
    playing.release();
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
  });

  it('two feeds with the same ids never share a lookup', async () => {
    const reader = new HeldReader();
    const c = store(reader);
    const copy = { ...SHOW, key: 'https://mirror.example.org/feed.xml', feedUrl: 'https://mirror.example.org/feed.xml' } as Show;
    c.setShowAllowed(copy.key, true);
    const one = c.open(ep(GUID), SHOW), two = c.open(ep(GUID, {}, copy), copy);
    expect(two.state).not.toBe(one.state);
    await settle(1);
    expect(reader.calls).toHaveLength(2);
    c.setShowAllowed(copy.key, false);
    expect(reader.calls[1]!.signal!.aborted).toBe(true);
    expect(reader.calls[0]!.signal!.aborted).toBe(false);
    reader.calls[0]!.answer([sign(alice, 1, about, 'Hi')]);
    await settle();
    reader.calls[2]?.answer([]);
    await settle();
    expect(one.state.status).toBe('ready');
  });

  it('another tab: a stale write can’t turn comments back on, and its change stops lookups here', async () => {
    const reader = new HeldReader();
    const tabA = store(reader), tabB = store(reader);
    const live = tabB.open(ep(), SHOW);
    await settle(1);
    tabA.setEnabled(false);
    // Tab B still thinks it is on, and opens a directory show: only that show's key is written.
    tabB.markListed('https://feeds.example.org/other.xml', 'itunes');
    expect(storage.getItem(ENABLED_KEY)).toBe('false');
    expect(new Comments({ storage, relays: () => [], reader: new FakeReader() }).enabled).toBe(false);
    // Before the storage event even arrives, tab B reads storage before any lookup.
    expect(tabB.open(ep('aaaaaaaa-0000-4000-8000-000000000000'), SHOW).state.status).toBe('off');
    // The storage event: tab B stops what it had running.
    tabB.storageChanged(ENABLED_KEY);
    expect(tabB.enabled).toBe(false);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(live.state.status).toBe('loading');
    expect(reader.calls).toHaveLength(1);
  });

  it('another tab turning a show off stops its lookups here', async () => {
    const reader = new HeldReader();
    const paid = { ...SHOW, key: 'https://members.example.com/feed', feedUrl: 'https://members.example.com/feed' } as Show;
    const tabA = store(reader), tabB = store(reader);
    tabA.setShowAllowed(paid.key, true);
    tabB.storageChanged(SHOW_KEY + paid.key);
    tabB.open(ep(GUID, {}, paid), paid);
    await settle(1);
    tabA.setShowAllowed(paid.key, false);
    tabB.storageChanged(SHOW_KEY + paid.key);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(tabB.open(ep(GUID, {}, paid), paid).state.status).toBe('show-off');
  });

  it('a development build’s single record is removed, and changes nothing', () => {
    storage.setItem('sofa-podcasts:comments', JSON.stringify({ show: false }));
    const c = store(new FakeReader());
    expect(storage.getItem('sofa-podcasts:comments')).toBeNull();
    expect(c.enabled).toBe(true);
  });

  it('a slow relay: the comments that came are shown, and asked for again a minute later', async () => {
    let now = NOW * 1000;
    const reader = new FakeReader([sign(alice, 1, about, 'Came in time')]);
    reader.partial = true;
    const c = store(reader, () => now);
    const s = c.open(ep(), SHOW);
    await settle();
    expect(s.state.status).toBe('ready-partial');
    expect(s.state.comments.map((x) => x.text)).toEqual(['Came in time']);
    const asked = reader.asked.length;
    expect(c.open(ep(), SHOW).state).toBe(s.state); // kept for now
    expect(reader.asked).toHaveLength(asked);
    now += RETRY_AFTER_MS + 1000;
    reader.partial = false;
    const again = c.open(ep(), SHOW);
    expect(again.state.status).toBe('loading');
    await settle();
    expect(again.state.status).toBe('ready');
    // Nothing came in time: failed, not "no comments".
    const none = new FakeReader([]);
    none.partial = true;
    const other = store(none, () => now, undefined, new MemoryStorage()).open(ep(), SHOW);
    await settle();
    expect(other.state.status).toBe('failed');
  });

  it('a show added by address: if turning it on can’t be saved, it stays off', async () => {
    class FullStorage extends MemoryStorage {
      override setItem(k: string, v: string) { if (k.startsWith(SHOW_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    const c = new Comments({ storage: new FullStorage(), relays: () => ['wss://relay.example.com'], reader });
    const typed = { ...SHOW, key: 'https://typed.example.com/feed', feedUrl: 'https://typed.example.com/feed' } as Show;
    expect(c.setShowAllowed(typed.key, true)).toBe(false);
    expect(c.showAllowed(typed.key)).toBe(false);
    expect(c.open(ep(GUID, {}, typed), typed).state.status).toBe('show-off');
    await settle();
    expect(reader.asked).toHaveLength(0);
    // Saved: on.
    const ok = new Comments({ storage: new MemoryStorage(), relays: () => ['wss://relay.example.com'], reader });
    expect(ok.setShowAllowed(typed.key, true)).toBe(true);
    expect(ok.showAllowed(typed.key)).toBe(true);
    // Turning off that can't be saved still holds now (it fails closed), and says so.
    class StuckStorage extends MemoryStorage {
      override removeItem(_k: string) { throw new DOMException('refused', 'SecurityError'); }
    }
    const stuck = new Comments({ storage: new StuckStorage(), relays: () => ['wss://relay.example.com'], reader });
    stuck.setShowAllowed(typed.key, true);
    expect(stuck.setShowAllowed(typed.key, false)).toBe(false);
    expect(stuck.showAllowed(typed.key)).toBe(false);
    expect(stuck.open(ep(GUID, {}, typed), typed).state.status).toBe('show-off');
  });

  it('directory shows: past 2,000, the longest unopened is let go, as it is written', () => {
    let now = NOW * 1000;
    const c = new Comments({ storage, relays: () => [], reader: new FakeReader(), now: () => now });
    for (let i = 0; i < 2000; i++) { now += 1; c.markListed(`https://shows.example.com/${i}`, 'podcastindex'); }
    now += 1;
    c.markListed('https://shows.example.com/0', 'podcastindex'); // opened again: now the newest
    now += 1;
    c.markListed('https://shows.example.com/new', 'itunes');
    expect(Object.keys(c.listed)).toHaveLength(2000);
    expect(c.isListed('https://shows.example.com/0')).toBe(true);
    expect(c.isListed('https://shows.example.com/1')).toBe(false);
    expect(c.isListed('https://shows.example.com/new')).toBe(true);
    expect(storage.getItem(`${LISTED_KEY}https://shows.example.com/1`)).toBeNull();
    expect([...storage.map.keys()].filter((k) => k.startsWith(LISTED_KEY))).toHaveLength(2000);
  });

  it('the show’s no is remembered from any read, holds for every copy, and no thread outweighs it', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    const threaded = ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` });
    // A show copy's own flag is not the word: the record from the latest read is.
    expect(store(new FakeReader(), undefined, undefined, new MemoryStorage()).open(ep(), { ...SHOW, commentsOff: true } as Show).state.status).toBe('loading');
    // From a read of the feed: for any copy, with any show copy (an old one without the flag too).
    c.notePublisher(SHOW.key, true);
    expect(storage.getItem(PUBLISHER_OFF_KEY + SHOW.key)).not.toBeNull();
    expect(c.open(threaded, SHOW).state.status).toBe('publisher-off');
    expect(c.open(ep(), undefined).state.status).toBe('publisher-off');
    expect(store(reader).open(threaded, SHOW).state.status).toBe('publisher-off'); // after a restart
    await settle();
    expect(reader.asked).toHaveLength(0);
    // Item-level "disabled" still turns off just that one.
    c.notePublisher(SHOW.key, false);
    expect(storage.getItem(PUBLISHER_OFF_KEY + SHOW.key)).toBeNull();
    expect(c.open(ep(GUID, { commentsOff: true }), SHOW).state.status).toBe('publisher-off');
    expect(c.open(threaded, { ...SHOW, commentsOff: true } as Show).state.status).toBe('loading'); // an old show copy
  });

  it('2,001 publishers’ no: every one kept (the listed cap doesn’t touch them); past 10,000 the oldest go', () => {
    let now = NOW * 1000;
    const c = new Comments({ storage, relays: () => [], reader: new FakeReader(), now: () => now });
    for (let i = 0; i < 2001; i++) { now += 1; c.markListed(`https://shows.example.com/${i}`, 'podcastindex'); c.notePublisher(`https://shows.example.com/${i}`, true); }
    const denials = () => [...storage.map.keys()].filter((k) => k.startsWith(PUBLISHER_OFF_KEY));
    expect(denials()).toHaveLength(2001);
    expect(c.open(ep(GUID, {}, { ...SHOW, key: 'https://shows.example.com/0' } as Show), { ...SHOW, key: 'https://shows.example.com/0' } as Show).state.status).toBe('publisher-off');
    // Their own cap: 10,000, the oldest first.
    for (let i = 2001; i < 10_000; i++) storage.setItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/${i}`, JSON.stringify({ at: NOW * 1000 + 5000 + i }));
    now = NOW * 1000 + 100_000;
    c.notePublisher('https://shows.example.com/newest', true);
    expect(denials()).toHaveLength(10_000);
    expect(storage.getItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/0`)).toBeNull();
    expect(storage.getItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/1`)).not.toBeNull();
  });

  it('a publisher’s no that can’t be saved is held for the session, whatever storage says', async () => {
    class NoDenials extends MemoryStorage {
      override setItem(k: string, v: string) { if (k.startsWith(PUBLISHER_OFF_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const reader = new FakeReader();
    const c = store(reader, undefined, undefined, new NoDenials());
    c.notePublisher(SHOW.key, true);
    c.storageChanged(null); // storage cleared elsewhere: still held
    expect(c.open(ep(), SHOW).state.status).toBe('publisher-off');
    await settle();
    expect(reader.asked).toHaveLength(0);
    c.notePublisher(SHOW.key, false); // only a later read lifts it
    expect(c.open(ep(), SHOW).state.status).toBe('loading');
  });

  it('a held no is let go once it saves, or when another tab’s read lifts it', () => {
    let full = true;
    class Flaky extends MemoryStorage {
      override setItem(k: string, v: string) { if (full && k.startsWith(PUBLISHER_OFF_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const shared = new Flaky();
    const a = store(new HeldReader(), undefined, undefined, shared), b = store(new HeldReader(), undefined, undefined, shared);
    // Held, then saved on a later read: storage has it now, so a lift elsewhere reaches here.
    a.notePublisher(SHOW.key, true);
    full = false;
    a.notePublisher(SHOW.key, true);
    b.notePublisher(SHOW.key, false);
    a.storageChanged(PUBLISHER_OFF_KEY + SHOW.key);
    expect(a.open(ep(), SHOW).state.status).toBe('loading');
    // Held (never saved), then another tab's read lifts it: its record's removal reaches here.
    const other = { ...SHOW, key: 'https://other.example.com/feed.xml', feedUrl: 'https://other.example.com/feed.xml' } as Show;
    a.markListed(other.key, 'itunes');
    b.notePublisher(other.key, true); // saved by B
    full = true;
    a.notePublisher(other.key, true); // A's own write fails: held
    b.notePublisher(other.key, false);
    a.storageChanged(PUBLISHER_OFF_KEY + other.key);
    expect(a.open(ep(GUID, {}, other), other).state.status).toBe('loading');
    // A whole-storage clear is no lift.
    a.notePublisher(SHOW.key, true);
    a.storageChanged(null);
    expect(a.open(ep(), SHOW).state.status).toBe('publisher-off');
  });

  it('saved and held denials together keep to 10,000: the oldest goes, whichever kind', () => {
    let full = false, now = NOW * 1000;
    class Flaky extends MemoryStorage {
      override setItem(k: string, v: string) { if (full && k.startsWith(PUBLISHER_OFF_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const shared = new Flaky();
    for (let i = 0; i < 10_000; i++) shared.setItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/${i}`, JSON.stringify({ at: NOW * 1000 + i }));
    const c = new Comments({ storage: shared, relays: () => [], reader: new FakeReader(), now: () => now });
    const show = (i: number | string) => ({ ...SHOW, key: `https://shows.example.com/${i}`, feedUrl: `https://shows.example.com/${i}` }) as Show;
    const off = (sh: Show) => c.open(ep(GUID, {}, sh), sh).state.status === 'publisher-off';
    full = true;
    now = NOW * 1000 + 50_000;
    c.notePublisher(show('held').key, true); // can't be saved: held
    expect(off(show('held'))).toBe(true);
    expect(off(show(0))).toBe(false); // the oldest saved one is let go
    expect(shared.getItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/0`)).toBeNull();
    expect(off(show(1))).toBe(true);
    expect(off(show(9_999))).toBe(true);
    expect([...shared.map.keys()].filter((k) => k.startsWith(PUBLISHER_OFF_KEY))).toHaveLength(9_999);
  });

  it('a saved no confirmed again while writes fail counts as new: the next one past the cap takes another', () => {
    let full = false, now = NOW * 1000;
    class Flaky extends MemoryStorage {
      override setItem(k: string, v: string) { if (full && k.startsWith(PUBLISHER_OFF_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const shared = new Flaky();
    for (let i = 0; i < 10_000; i++) shared.setItem(`${PUBLISHER_OFF_KEY}https://shows.example.com/${i}`, JSON.stringify({ at: NOW * 1000 + i }));
    const c = new Comments({ storage: shared, relays: () => [], reader: new FakeReader(), now: () => now });
    const show = (i: number | string) => ({ ...SHOW, key: `https://shows.example.com/${i}`, feedUrl: `https://shows.example.com/${i}` }) as Show;
    const off = (sh: Show) => c.open(ep(GUID, {}, sh), sh).state.status === 'publisher-off';
    full = true;
    now = NOW * 1000 + 50_000;
    c.notePublisher(show(0).key, true); // the oldest, read again: still no (held, now)
    now += 1;
    c.notePublisher(show('new').key, true);
    expect(off(show(0))).toBe(true); // just confirmed: kept
    expect(off(show(1))).toBe(false); // the oldest now
    expect(off(show('new'))).toBe(true);
  });

  it('a no that can’t be saved, well under the cap: no storage key is read', () => {
    let keyReads = 0;
    class Counting extends MemoryStorage {
      override key(i: number) { keyReads++; return super.key(i); }
      override setItem(k: string, v: string) { if (k.startsWith(PUBLISHER_OFF_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const shared = new Counting();
    for (let i = 0; i < 2000; i++) shared.setItem(`${LISTED_KEY}https://shows.example.com/${i}`, JSON.stringify({ from: 'itunes', at: NOW * 1000 + i }));
    const c = new Comments({ storage: shared, relays: () => [], reader: new FakeReader() });
    keyReads = 0;
    c.notePublisher(SHOW.key, true);
    expect(keyReads).toBe(0);
    expect(c.open(ep(), SHOW).state.status).toBe('publisher-off');
  });

  it('held denials keep to the same 10,000: the oldest goes', () => {
    const c = new Comments({ storage: null, relays: () => [], reader: new FakeReader() });
    const show = (i: number) => ({ ...SHOW, key: `https://shows.example.com/${i}`, feedUrl: `https://shows.example.com/${i}` }) as Show;
    for (let i = 0; i <= 10_000; i++) c.notePublisher(show(i).key, true);
    expect(c.open(ep(GUID, {}, show(10_000)), show(10_000)).state.status).toBe('publisher-off');
    expect(c.open(ep(GUID, {}, show(1)), show(1)).state.status).toBe('publisher-off');
    expect(c.open(ep(GUID, {}, show(0)), show(0)).state.status).not.toBe('publisher-off');
  });

  it('the show’s no, said on a read, stops a lookup running now, and another tab’s too', async () => {
    const reader = new HeldReader();
    const shared = new MemoryStorage();
    const a = store(reader, undefined, undefined, shared), b = store(reader, undefined, undefined, shared);
    a.open(ep(), SHOW);
    b.open(ep(), SHOW);
    expect(reader.calls).toHaveLength(2);
    a.notePublisher(SHOW.key, true);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    b.storageChanged(PUBLISHER_OFF_KEY + SHOW.key);
    expect(reader.calls[1]!.signal!.aborted).toBe(true);
    expect(b.publisherOff[SHOW.key]).toBe(true);
  });

  it('no storage at all: nothing claims to be saved', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    const c = new Comments({ storage: null, relays: () => ['wss://relay.example.com'], reader });
    const typed = { ...SHOW, key: 'https://typed.example.com/feed', feedUrl: 'https://typed.example.com/feed' } as Show;
    expect(c.setShowAllowed(typed.key, true)).toBe(false);
    expect(c.showAllowed(typed.key)).toBe(false);
    expect(c.open(ep(GUID, {}, typed), typed).state.status).toBe('show-off');
    expect(c.setEnabled(false)).toBe(false);
    expect(c.enabled).toBe(false); // off holds for now
    expect(c.open(ep(), SHOW).state.status).toBe('off');
    expect(c.setEnabled(true)).toBe(false);
    // Listed and the publisher's no still hold for the session, capped.
    c.markListed(SHOW.key, 'itunes');
    expect(c.isListed(SHOW.key)).toBe(true);
    c.notePublisher(SHOW.key, true);
    expect(c.open(ep(), SHOW).state.status).toBe('publisher-off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('a global Off that can’t be saved: stops now, and says it won’t last', async () => {
    class NoEnabled extends MemoryStorage {
      override setItem(k: string, v: string) { if (k === ENABLED_KEY) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    const reader = new HeldReader();
    const shared = new NoEnabled();
    const c = store(reader, undefined, undefined, shared);
    c.open(ep(), SHOW);
    expect(c.setEnabled(false)).toBe(false);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(c.open(ep(), SHOW).state.status).toBe('off');
    expect(store(reader, undefined, undefined, shared).enabled).toBe(true); // as the message says
  });

  it('two tabs opening 2,001 directory shows between them keep to 2,000 together', () => {
    let now = NOW * 1000;
    const shared = new MemoryStorage();
    const tabs: Comments[] = [];
    const tab = (): Comments => {
      let me: Comments | undefined;
      const tell = (k: string) => { for (const t of tabs) if (t !== me) t.storageChanged(k); };
      const storage: CommentsStorage = {
        get length() { return shared.length; },
        key: (i) => shared.key(i),
        getItem: (k) => shared.getItem(k),
        setItem: (k, v) => { shared.setItem(k, v); tell(k); },
        removeItem: (k) => { shared.removeItem(k); tell(k); },
      };
      me = new Comments({ storage, relays: () => [], reader: new FakeReader(), now: () => now });
      tabs.push(me);
      return me;
    };
    const a = tab(), b = tab();
    for (let i = 0; i < 2001; i++) { now += 1; (i % 2 ? b : a).markListed(`https://shows.example.com/${i}`, 'podcastindex'); }
    expect([...shared.map.keys()].filter((k) => k.startsWith(LISTED_KEY))).toHaveLength(2000);
    expect(Object.keys(a.listed)).toHaveLength(2000);
    expect(Object.keys(b.listed)).toHaveLength(2000);
    expect(a.isListed('https://shows.example.com/0') || b.isListed('https://shows.example.com/0')).toBe(false);
    expect(a.isListed('https://shows.example.com/2000') && b.isListed('https://shows.example.com/1999')).toBe(true);
  });

  it('a show without a guid (added by address, turned on): replies to its socialInteract root are still found', async () => {
    // (A directory show without one has the spec's derived guid: tests/podcast-guid.test.ts.)
    const noGuid = { ...SHOW, key: 'https://typed.example.com/feed.xml', feedUrl: 'https://typed.example.com/feed.xml', podcastGuid: undefined } as Show;
    const reader = new FakeReader([sign(alice, 1, [['e', ROOT, '', 'root']], 'Reply to the show'), sign(bob, 1, about, 'Ids only')]);
    const c = store(reader);
    c.setShowAllowed(noGuid.key, true);
    const s = c.open(ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` }, noGuid), noGuid);
    await settle();
    expect(s.state.status).toBe('ready');
    expect(s.state.comments.map((x) => x.text)).toEqual(['Reply to the show']);
    expect(JSON.stringify(reader.asked[0]!.filters)).not.toContain('podcast:');
  });

  it('directory shows are remembered', () => {
    store(new FakeReader());
    const again = new Comments({ storage, relays: () => [], reader: new FakeReader() });
    expect(again.isListed(SHOW.key)).toBe(true);
    expect(again.isListed('https://typed.example.com/feed')).toBe(false);
  });
});

describe('the publisher’s no, through the library (browsed shows)', () => {
  const FEED_URL = 'https://browse.example.com/feed.xml';
  const xml = (off: boolean) => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Browsed</title>
    <podcast:guid>${SHOW_GUID}</podcast:guid>${off ? '<podcast:socialInteract protocol="disabled" />' : ''}
    <item><title>One</title><guid>${GUID}</guid><enclosure url="https://browse.example.com/1.mp3" type="audio/mpeg" length="1"/>
    <podcast:socialInteract protocol="nostr" uri="nostr:${nip19.noteEncode(ROOT)}" /></item></channel></rss>`;
  const other = (url: string) => `<?xml version="1.0"?><rss version="2.0"><channel><title>${url}</title><item><title>E</title><guid>${url}-1</guid><enclosure url="${url}.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
  const setUp = (off: () => boolean) => {
    const library = new Library(memoryKV(), async (url) => parseFeed(url === FEED_URL ? xml(off()) : other(url), url));
    const c = new Comments({ storage: new MemoryStorage(), relays: () => ['wss://relay.example.com'], reader: socketReader() });
    library.onRead = (parsed) => c.notePublisher(parsed.show.key, parsed.show.commentsOff === true);
    c.markListed(FEED_URL, 'podcastindex');
    return { library, c };
  };

  it('the app tells the comments store of every read of a feed', async () => {
    const { app } = await import('../src/lib/app.svelte.ts');
    const real = await vi.importActual<typeof import('../src/ui/comments.ts')>('../src/ui/comments.ts');
    try {
      app.library.onRead!(parseFeed(xml(true), FEED_URL));
      expect(real.comments.publisherOff[FEED_URL]).toBe(true);
      app.library.onRead!(parseFeed(xml(false), FEED_URL));
      expect(real.comments.publisherOff[FEED_URL]).toBeUndefined();
    } finally {
      globalThis.localStorage?.removeItem(PUBLISHER_OFF_KEY + FEED_URL);
    }
  });

  it('a browsed show whose channel says no, with an item thread: no socket at all', async () => {
    const { library, c } = setUp(() => true);
    const parsed = await library.openShow(FEED_URL);
    const episode = parsed.episodes[0]!;
    expect(library.isSubscribed(FEED_URL)).toBe(false);
    expect(episode.nostrThread).toBeTruthy();
    expect(c.open(library.latest(episode), library.show(episode.showKey)).state.status).toBe('publisher-off');
    expect(c.open(episode, undefined).state.status).toBe('publisher-off');
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('a stale Subscribe after another tab heard the no: no read, no lift, no socket', async () => {
    let reads = 0;
    const shared = new MemoryStorage();
    const library = new Library(memoryKV(), async (url) => { reads++; return parseFeed(xml(false), url); });
    const a = new Comments({ storage: shared, relays: () => ['wss://relay.example.com'], reader: socketReader() });
    const b = new Comments({ storage: shared, relays: () => ['wss://relay.example.com'], reader: socketReader() });
    library.onRead = (parsed) => a.notePublisher(parsed.show.key, parsed.show.commentsOff === true);
    a.markListed(FEED_URL, 'podcastindex');
    const page = await library.openShow(FEED_URL); // the show page holds this read
    expect(reads).toBe(1);
    b.notePublisher(FEED_URL, true); // tab B read the feed since: the publisher says no
    a.storageChanged(PUBLISHER_OFF_KEY + FEED_URL);
    await library.subscribe(page); // Subscribe hands the old read back
    expect(reads).toBe(1);
    expect(a.publisherOff[FEED_URL]).toBe(true);
    expect(a.open(library.latest(page.episodes[0]!), library.show(FEED_URL)).state.status).toBe('publisher-off');
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('unsubscribed while a refresh was out: the no it brings back is still heard', async () => {
    let answer: (xml: string) => void = () => {};
    let first = true;
    const library = new Library(memoryKV(), async (url) => {
      if (first) { first = false; return parseFeed(xml(false), url); }
      return parseFeed(await new Promise<string>((resolve) => { answer = resolve; }), url);
    });
    const c = new Comments({ storage: new MemoryStorage(), relays: () => ['wss://relay.example.com'], reader: socketReader() });
    library.onRead = (parsed) => c.notePublisher(parsed.show.key, parsed.show.commentsOff === true);
    c.markListed(FEED_URL, 'podcastindex');
    const page = await library.openShow(FEED_URL);
    await library.subscribe(page);
    const episode = page.episodes[0]!;
    library.updateProgress(episode, 60, 600);
    const refresh = library.refreshAll();
    await settle(1);
    await library.unsubscribe(FEED_URL);
    answer(xml(true));
    await refresh;
    expect(c.publisherOff[FEED_URL]).toBe(true);
    expect(c.open(library.latest(episode), library.show(FEED_URL)).state.status).toBe('publisher-off');
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('a no lifted by a later read stays lifted, even with an old show copy saying it', async () => {
    let off = true;
    const { library, c } = setUp(() => off);
    const first = await library.openShow(FEED_URL);
    const episode = first.episodes[0]!;
    library.updateProgress(episode, 60, 600); // kept, with the show as it was: saying no
    expect(c.open(library.latest(episode), library.show(FEED_URL)).state.status).toBe('publisher-off');
    off = false;
    await library.openShow(FEED_URL); // the publisher has lifted it
    for (let i = 0; i < 6; i++) await library.openShow(`https://other.example.com/${i}`);
    expect(library.episodes[FEED_URL]).toBeUndefined();
    const show = library.show(FEED_URL);
    expect(show?.commentsOff).toBe(true); // the kept copy still says no
    const handle = c.open(library.latest(episode), show);
    expect(handle.state.status).toBe('loading');
    handle.release();
  });

  it('a browsed episode kept after its show left the browse cache: the later no still holds', async () => {
    let off = false;
    const { library, c } = setUp(() => off);
    const first = await library.openShow(FEED_URL);
    const episode = first.episodes[0]!;
    library.updateProgress(episode, 60, 600); // part-heard: kept, with the show as it was then
    off = true;
    await library.openShow(FEED_URL); // the publisher has said no since
    for (let i = 0; i < 6; i++) await library.openShow(`https://other.example.com/${i}`);
    expect(library.episodes[FEED_URL]).toBeUndefined(); // gone from the browse cache
    const kept = library.latest(episode), show = library.show(episode.showKey);
    expect(show?.commentsOff).toBeUndefined(); // the kept show copy predates the no
    expect(c.open(kept, show).state.status).toBe('publisher-off');
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });
});

describe('the one gate, partial reads and unchecked feeds (too big to read whole)', () => {
  const BIG_URL = 'https://big.example.com/feed.xml';
  const relays = () => ['wss://relay.example.com'];
  /**
   * 260 episodes of ~20 kB: past MAX_FEED_CHARS, so the last dozen or so are cut. `tailNo`: the
   * show's own no after a long tail, which is cut too.
   */
  const bigFeed = ({ tailNo = false } = {}) => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Big</title><podcast:guid>${SHOW_GUID}</podcast:guid>${
    Array.from({ length: 260 }, (_, i) => `<item><title>E${i}</title><guid>big-${i}</guid><description>${'x'.repeat(20_000)}</description><enclosure url="https://big.example.com/${i}.mp3" type="audio/mpeg" length="1"/></item>`).join('')
  }${tailNo ? `<description>${'y'.repeat(150_000)}</description><podcast:socialInteract protocol="disabled"/>` : ''}</channel></rss>`;
  /** The same show, small: read whole. `itemNo`: big-0 says no. */
  const smallFeed = ({ showNo = false, itemNo = false } = {}) => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Big</title><podcast:guid>${SHOW_GUID}</podcast:guid>${showNo ? '<podcast:socialInteract protocol="disabled"/>' : ''}<item><title>E0</title><guid>big-0</guid>${itemNo ? '<podcast:socialInteract protocol="disabled"/>' : ''}<enclosure url="https://big.example.com/0.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
  const bigShow = { ...SHOW, key: BIG_URL, feedUrl: BIG_URL };
  const store = (storage: MemoryStorage, reader: RelayReader) => {
    const c = new Comments({ storage, relays, reader });
    c.markListed(BIG_URL, 'podcastindex');
    return c;
  };

  it('a partial read keeps a saved show-wide no: only a read of the whole feed lifts it', async () => {
    const storage = new MemoryStorage(), reader = new FakeReader();
    new Comments({ storage, relays, reader }).notePublisher(BIG_URL, true); // an earlier session heard it
    const c = store(storage, reader);
    let xml = bigFeed({ tailNo: true });
    const library = new Library(memoryKV(), async (url) => parseFeed(xml, url));
    library.onRead = (parsed) => c.noteRead(parsed);
    const parsed = await library.openShow(BIG_URL);
    expect(parsed.oversized).toEqual({ channel: true });
    expect(parsed.show.commentsOff).toBeUndefined(); // its no was in what was cut
    expect(c.publisherSaysNo(BIG_URL)).toBe(true);
    expect(c.open(library.latest(parsed.episodes[0]!), library.show(BIG_URL)).state.status).toBe('publisher-off');
    // Nor a partial read whose show details were all read (no no in them): still partial.
    xml = bigFeed();
    expect((await library.openShow(BIG_URL)).oversized).toEqual({ channel: false });
    expect(c.publisherSaysNo(BIG_URL)).toBe(true);
    await settle();
    expect(reader.asked).toHaveLength(0);
    // Read whole, without the no: lifted.
    xml = smallFeed();
    await library.openShow(BIG_URL);
    expect(c.publisherSaysNo(BIG_URL)).toBe(false);
  });

  it('a partial read never lifts an episode’s no a kept copy says: only a read of the whole feed does', async () => {
    let read = () => parseFeed(smallFeed({ itemNo: true }), BIG_URL);
    const library = new Library(memoryKV(), async () => read());
    const first = await library.openShow(BIG_URL);
    const episode = first.episodes[0]!;
    library.addToQueue(episode);
    expect(library.latest(episode).commentsOff).toBe(true);
    // A partial read (as if cut) in which big-0 no longer says no.
    read = () => ({ ...parseFeed(smallFeed(), BIG_URL), oversized: { channel: false } });
    const partial = await library.openShow(BIG_URL);
    expect(partial.episodes[0]!.commentsOff).toBe(true);
    expect(partial.deniedItems).toEqual(['big-0']);
    expect(library.latest(episode).commentsOff).toBe(true);
    expect(library.queue[0]!.commentsOff).toBe(true);
    read = () => parseFeed(smallFeed(), BIG_URL);
    await library.openShow(BIG_URL);
    expect(library.latest(episode).commentsOff).toBeUndefined();
    expect(library.queue[0]!.commentsOff).toBeUndefined();
  });

  it('a private feed only looked at (read whole, too big to read whole, refused as too big): after a restart, no key or value saved holds its address or token; what was saved still counts', async () => {
    const TOKEN = 's3cr3t-subscriber-token';
    const PRIVATE = `https://private.example.com/feed.xml?token=${TOKEN}`;
    // Guid-less: each episode's guid is its audio address, which holds the token too.
    const episodes = (n: number, pad: number) => Array.from({ length: n }, (_, i) => `<item><title>E${i}</title><description>${'x'.repeat(pad)}</description><enclosure url="https://private.example.com/${i}.mp3?token=${TOKEN}" type="audio/mpeg" length="1"/></item>`).join('');
    const feed = (items: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Members</title><podcast:guid>${SHOW_GUID}</podcast:guid>${items}</channel></rss>`;
    const storage = new MemoryStorage(), kv = memoryKV(), reader = new FakeReader();
    const saved = async () => JSON.stringify([...storage.map.entries(), ...Object.entries(await kv.list(''))]);
    const c1 = new Comments({ storage, relays, reader });
    let read = (): ReturnType<typeof parseFeed> => parseFeed(feed(episodes(2, 10)), PRIVATE);
    const lib1 = new Library(kv, async () => read());
    lib1.onRead = (parsed) => c1.noteRead(parsed);
    lib1.onTooBig = (url) => c1.noteUnchecked(url, { show: true, read: [] });
    await lib1.load();
    await lib1.openShow(PRIVATE); // read whole
    expect(await kv.get(`ids-v2:${digest(PRIVATE)}`)).toBe(true);
    read = () => { throw new FeedTooBig('too big'); };
    await expect(lib1.openShow(PRIVATE)).rejects.toBeInstanceOf(FeedTooBig);
    expect(c1.feedUnchecked(PRIVATE)).toBe(true);
    for (const at of [TOKEN, 'private.example.com']) expect(await saved()).not.toContain(at);
    read = () => parseFeed(feed(episodes(260, 20_000)), PRIVATE); // too big to read whole: the part read is saved
    const part = (await lib1.openShow(PRIVATE)).episodes;
    expect(part[0]!.guid).toContain(TOKEN);
    expect(c1.feedUnchecked(PRIVATE, part[0]!.guid)).toBe(false);
    expect(c1.feedUnchecked(PRIVATE, 'https://private.example.com/259.mp3?token=' + TOKEN)).toBe(true);
    await lib1.flush();
    // A restart: what was saved.
    const c2 = new Comments({ storage, relays, reader });
    const lib2 = new Library(kv, async () => read());
    await lib2.load();
    for (const at of [TOKEN, 'private.example.com']) expect(await saved()).not.toContain(at);
    expect(c2.feedUnchecked(PRIVATE)).toBe(false);
    expect(c2.feedUnchecked(PRIVATE, part[0]!.guid)).toBe(false);
    expect(c2.feedUnchecked(PRIVATE, 'https://private.example.com/259.mp3?token=' + TOKEN)).toBe(true);
  });

  it('unchecked is saved: after a restart, Continue listening asks nothing; a read of the whole feed clears it', async () => {
    const storage = new MemoryStorage(), kv = memoryKV(), reader = new FakeReader();
    const c1 = store(storage, reader);
    const lib1 = new Library(kv, async (url) => parseFeed(bigFeed({ tailNo: true }), url));
    lib1.onRead = (parsed) => c1.noteRead(parsed);
    await lib1.load();
    const parsed = await lib1.openShow(BIG_URL); // not subscribed
    const episode = parsed.episodes[0]!;
    lib1.updateProgress(episode, 60, 600);
    await lib1.flush();
    expect(c1.open(lib1.latest(episode), lib1.show(BIG_URL)).state.status).toBe('unchecked');
    // A restart: the library and the store as saved, and no feed read.
    const lib2 = new Library(kv, async () => { throw new Error('not read'); });
    await lib2.load();
    const c2 = new Comments({ storage, relays, reader });
    const resumed = lib2.continueListening[0]!;
    expect(resumed.id).toBe(episode.id);
    expect(c2.feedUnchecked(BIG_URL)).toBe(true);
    expect(c2.mayQueryComments(BIG_URL, SHOW_GUID, resumed.guid)).toBe(false);
    expect(c2.open(lib2.latest(resumed), lib2.show(resumed.showKey)).state.status).toBe('unchecked');
    await settle();
    expect(reader.asked).toHaveLength(0);
    c2.noteRead(parseFeed(smallFeed(), BIG_URL));
    expect(c2.feedUnchecked(BIG_URL)).toBe(false);
    expect(storage.getItem(UNCHECKED_KEY + digest(BIG_URL))).toBeNull();
  });

  it('the narrower rule: an episode in the part read still gets comments; one cut, or every one when the show’s details were cut, can’t be checked', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', 'podcast:item:guid:big-0'], ['i', FEED]], 'Hi')]);
    const c = store(new MemoryStorage(), reader);
    const parsed = parseFeed(bigFeed(), BIG_URL);
    expect(parsed.oversized).toEqual({ channel: false });
    c.noteRead(parsed);
    const kept = parsed.episodes[0]!;
    expect(kept.guid).toBe('big-0');
    expect(c.mayQueryComments(BIG_URL, SHOW_GUID, 'big-0')).toBe(true);
    const handle = c.open(kept, parsed.show);
    expect(handle.state.status).toBe('loading');
    await settle();
    expect(handle.state.status).toBe('ready');
    expect(handle.state.comments.map((x) => x.text)).toEqual(['Hi']);
    expect(reader.asked.length).toBeGreaterThan(0);
    // One cut from the end (a copy kept from before, say): not read, so not checked.
    expect(parsed.episodes.some((e) => e.guid === 'big-259')).toBe(false);
    expect(c.open(ep('big-259', {}, bigShow), bigShow).state.status).toBe('unchecked');
    // The show's own details cut too: none can be checked, the one read included.
    c.noteRead(parseFeed(bigFeed({ tailNo: true }), BIG_URL));
    expect(c.open(ep('big-1', {}, bigShow), bigShow).state.status).toBe('unchecked');
  });

  it('the one gate: a no kept elsewhere (Home’s, deniedElsewhere) stops every lookup, whatever copy is in hand', async () => {
    const reader = new FakeReader();
    const c = store(new MemoryStorage(), reader);
    const asked: unknown[][] = [];
    let said: 'show' | 'episode' | null = 'episode';
    c.deniedElsewhere = (...args) => { asked.push(args); return said; };
    expect(c.commentsGate(BIG_URL, SHOW_GUID, 'big-0')).toBe('episode-no');
    expect(c.open(ep('big-0', {}, bigShow), bigShow).state.status).toBe('publisher-off');
    expect(asked).toContainEqual([BIG_URL, SHOW_GUID, 'big-0']); // by the feed, the show's guid, and the episode's
    said = 'show';
    expect(c.commentsGate(BIG_URL, SHOW_GUID, 'big-0')).toBe('show-no');
    said = null;
    expect(c.commentsGate(BIG_URL, SHOW_GUID, 'big-0', { commentsOff: true })).toBe('episode-no'); // the copy in hand's own no
    expect(c.commentsGate(BIG_URL, SHOW_GUID, 'big-0')).toBe('open');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });
});

describe('on screen', () => {
  let component: Record<string, unknown> | undefined;
  afterEach(() => { if (component) void unmount(component); component = undefined; document.body.innerHTML = ''; });

  function useStore(reader: RelayReader, { enabled = true, listed = true } = {}) {
    const store = new Comments({ storage: new MemoryStorage(), relays: () => ['wss://relay.example.com'], reader });
    if (listed) store.markListed(SHOW.key, 'itunes');
    store.setEnabled(enabled);
    current.store = store;
    return store;
  }

  async function render(reader: RelayReader, options: { enabled?: boolean; listed?: boolean; focus?: boolean; episode?: Episode; denied?: boolean; limit?: number } = {}) {
    const store = useStore(reader, options);
    if (options.denied) store.notePublisher(SHOW.key, true); // a read of the feed said no
    const Part = (await import('../src/ui/parts/Comments.svelte')).default;
    component = mount(Part, { target: document.body, props: { episode: options.episode ?? ep(), show: SHOW, focus: options.focus ?? false, limit: options.limit } });
    flushSync();
    await settle();
  }
  const statusText = () => document.querySelector('[data-key="comments-status"]')?.textContent;

  it('lists the comments as focusable rows, with the count, as plain text', async () => {
    const now = Math.floor(Date.now() / 1000);
    await render(new FakeReader([
      sign(alice, 1, about, 'Boosted “Episode” with 2,100 sats\n\n<b>bold?</b> https://example.com', now - 120),
      sign(bob, 1111, [['I', ITEM], ['i', ITEM], ['i', FEED]], 'Nice one', now - 7200),
    ]));
    expect(document.querySelector('[data-key="comments-count"]')!.textContent).toBe('2');
    const rows = document.querySelectorAll<HTMLElement>('[data-focusable][data-key^="comment-"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.tabIndex).toBe(0);
    expect(rows[0]!.textContent).toContain('⚡ 2,100 sats');
    expect(rows[0]!.textContent).toContain('2 min ago');
    expect(rows[0]!.querySelector('b, a')).toBeNull();
    expect(rows[0]!.textContent).toContain('<b>bold?</b> https://example.com');
  });

  it('inline (the episode page): the newest three, then All comments (n) shows the rest, the focus on the fourth', async () => {
    const now = Math.floor(Date.now() / 1000);
    await render(new FakeReader(['One', 'Two', 'Three', 'Four', 'Five'].map((text, i) => sign(i % 2 ? bob : alice, 1, about, text, now - 60 * (i + 1)))), { limit: 3 });
    const rows = () => [...document.querySelectorAll<HTMLElement>('[data-key^="comment-"]')].map((r) => r.querySelector('.text')!.textContent);
    expect(rows()).toEqual(['One', 'Two', 'Three']);
    const all = document.querySelector<HTMLElement>('[data-key="comments-all"]')!;
    expect(all.textContent).toBe('All comments (5)');
    all.click();
    await settle();
    expect(rows()).toEqual(['One', 'Two', 'Three', 'Four', 'Five']);
    expect((document.activeElement as HTMLElement).dataset.key).toBe('comment-3');
    expect(document.querySelector('[data-key="comments-all"]')).toBeNull();
  });

  it('inline, with three or fewer: no All comments', async () => {
    await render(new FakeReader([sign(alice, 1, about, 'Only one')]), { limit: 3 });
    expect(document.querySelectorAll('[data-key^="comment-"]')).toHaveLength(1);
    expect(document.querySelector('[data-key="comments-all"]')).toBeNull();
  });

  it('says when there are none, and fails quietly', async () => {
    await render(new FakeReader([]));
    expect(statusText()).toBe('No comments yet');
    void unmount(component!); component = undefined; document.body.innerHTML = '';
    await render(new FakeReader([], true));
    expect(statusText()).toBe('Couldn’t reach Nostr just now.');
  });

  it('a show added by address, and the publisher’s no, say so and ask nothing', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    await render(reader, { listed: false });
    expect(statusText()).toBe('Comments are off for shows added by address. Turn on in the show’s page.');
    void unmount(component!); component = undefined; document.body.innerHTML = '';
    await render(reader, { episode: ep(GUID, { commentsOff: true }) });
    expect(statusText()).toBe('The publisher has turned comments off for this episode.');
    // A plain line: nothing for the remote to stop on.
    expect(document.querySelector('[data-focusable]')).toBeNull();
    expect(document.querySelector('[data-key="comments-head"]')).toBeNull();
    expect(reader.asked).toHaveLength(0);
  });

  it('a slow relay: the comments that came are listed, and it says there may be more', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Came in time', Math.floor(Date.now() / 1000) - 60)]);
    reader.partial = true;
    await render(reader);
    expect(document.querySelectorAll('[data-focusable][data-key^="comment-"]')).toHaveLength(1);
    expect(document.querySelector('[data-key="comments-count"]')!.textContent).toBe('1');
    expect(statusText()).toContain('there may be more');
  });

  it('the show’s switch: a save that fails leaves it off and says so', async () => {
    class FullStorage extends MemoryStorage {
      override setItem(k: string, v: string) { if (k.startsWith(SHOW_KEY)) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    current.store = new Comments({ storage: new FullStorage(), relays: () => ['wss://relay.example.com'], reader: new FakeReader() });
    const { app } = await import('../src/lib/app.svelte.ts');
    const confirm = vi.spyOn(app.router, 'openDialog').mockImplementation((d) => { (d as { onConfirm?: () => void }).onConfirm?.(); });
    const typed = { ...SHOW, key: 'https://typed.example.com/feed', feedUrl: 'https://typed.example.com/feed' } as Show;
    const Part = (await import('../src/ui/parts/CommentsForShow.svelte')).default;
    component = mount(Part, { target: document.body, props: { show: typed } });
    flushSync();
    const button = document.querySelector<HTMLButtonElement>('[data-key="show-comments"]')!;
    button.click();
    flushSync();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(button.textContent).toContain('Off');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(app.toasts.at(-1)).toMatchObject({ text: 'Couldn’t save that setting', tone: 'error' });
    confirm.mockRestore();
  });

  it('Settings: an Off that can’t be saved says comments will be back after a restart', async () => {
    class NoEnabled extends MemoryStorage {
      override setItem(k: string, v: string) { if (k === ENABLED_KEY) throw new DOMException('full', 'QuotaExceededError'); super.setItem(k, v); }
    }
    current.store = new Comments({ storage: new NoEnabled(), relays: () => ['wss://relay.example.com'], reader: new FakeReader() });
    const { app } = await import('../src/lib/app.svelte.ts');
    const Settings = (await import('../src/ui/screens/Settings.svelte')).default;
    component = mount(Settings, { target: document.body });
    flushSync();
    const button = document.querySelector<HTMLButtonElement>('[data-key="n-comments"]')!;
    button.click();
    flushSync();
    expect(button.textContent).toBe('Off');
    expect(app.toasts.at(-1)).toMatchObject({ text: 'Couldn’t save that setting; comments will be back on after a restart', tone: 'error' });
  });

  it('switched off: shows nothing and asks nothing', async () => {
    const reader = new FakeReader([sign(alice, 1, about, 'Hi')]);
    await render(reader, { enabled: false });
    expect(document.querySelector('.comments')).toBeNull();
    expect(reader.asked).toHaveLength(0);
  });

  it('opened to read them, the head is where the focus starts; a late answer never moves it', async () => {
    const reader = new HeldReader();
    await render(reader, { focus: true });
    const head = document.querySelector<HTMLElement>('[data-key="comments-head"]')!;
    expect(head.hasAttribute('data-autofocus')).toBe(true);
    expect(head.hasAttribute('data-focusable')).toBe(true);
    expect(statusText()).toBe('Looking on Nostr…');
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    elsewhere.focus();
    reader.calls[0]!.answer([sign(alice, 1, about, 'Late')]);
    await settle();
    reader.calls[1]?.answer([]);
    await settle();
    expect(document.querySelectorAll('[data-key^="comment-"]')).toHaveLength(1);
    expect(document.activeElement).toBe(elsewhere);
  });

  it('closing the section stops its lookup', async () => {
    const reader = new HeldReader();
    await render(reader);
    void unmount(component!); component = undefined;
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
  });

  it('Now Playing: the Comments button works only once there are comments', async () => {
    const reader = new HeldReader();
    useStore(reader);
    const { app } = await import('../src/lib/app.svelte.ts');
    const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
    app.player.episode = ep();
    app.player.show = SHOW;
    component = mount(NowPlaying, { target: document.body });
    flushSync();
    await settle(1);
    const button = () => document.querySelector<HTMLButtonElement>('[data-key="np-comments"]')!;
    expect(button().disabled).toBe(true);
    reader.calls[0]!.answer([sign(alice, 1, about, 'Hi')]);
    await settle();
    reader.calls[1]?.answer([]);
    await settle();
    expect(button().disabled).toBe(false);
    expect(button().textContent).toContain('All comments (1)');
    // The newest (up to three) are shown under the buttons, to glance at: not stops for the remote.
    const said = document.querySelector('[data-key="np-said"]')!;
    expect(said.textContent).toContain('Hi');
    expect(said.querySelectorAll('[data-focusable]')).toHaveLength(0);
    app.player.episode = null;
  });

  it('Now Playing: an opt-out the feed says during playback stops the lookup and hides the button', async () => {
    const reader = new HeldReader();
    useStore(reader);
    const { app } = await import('../src/lib/app.svelte.ts');
    const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
    const playing = ep();
    app.library.shows = { [SHOW.key]: SHOW };
    app.library.episodes = { [SHOW.key]: [playing] };
    app.player.episode = playing; // the player keeps this copy
    app.player.show = SHOW;
    component = mount(NowPlaying, { target: document.body });
    flushSync();
    await settle(1);
    expect(document.querySelector('[data-key="np-comments"]')).not.toBeNull();
    expect(reader.calls).toHaveLength(1);
    // The feed is read again, and now says no comments.
    app.library.episodes = { [SHOW.key]: [{ ...playing, commentsOff: true }] };
    flushSync();
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(document.querySelector('[data-key="np-comments"]')).toBeNull();
    expect(reader.calls).toHaveLength(1);
    app.player.episode = null;
    app.library.shows = {};
    app.library.episodes = {};
  });

  it('Now Playing: no copy’s own thread outweighs the show’s no, until a read no longer says it', async () => {
    const reader = new HeldReader();
    useStore(reader);
    const { app } = await import('../src/lib/app.svelte.ts');
    const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
    const threaded = ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` });
    // The feed has rolled the episode off and now says no for the whole show; the player kept
    // an older copy that named its own thread.
    (current.store as Comments).notePublisher(SHOW.key, true);
    app.library.shows = { [SHOW.key]: { ...SHOW, commentsOff: true } };
    app.library.episodes = { [SHOW.key]: [ep('ffffffff-0000-4000-8000-000000000009')] };
    app.player.episode = threaded;
    app.player.show = SHOW;
    component = mount(NowPlaying, { target: document.body });
    flushSync();
    await settle(1);
    expect(reader.calls).toHaveLength(0);
    expect(document.querySelector('[data-key="np-comments"]')).toBeNull();
    // A read lists it with its own thread, but the channel still says no: still nothing.
    (current.store as Comments).notePublisher(SHOW.key, true);
    app.library.episodes = { [SHOW.key]: [threaded] };
    flushSync();
    await settle(1);
    expect(reader.calls).toHaveLength(0);
    // A later read no longer says no.
    (current.store as Comments).notePublisher(SHOW.key, false);
    app.library.shows = { [SHOW.key]: SHOW };
    flushSync();
    await settle(1);
    expect(reader.calls).toHaveLength(1);
    expect(document.querySelector('[data-key="np-comments"]')).not.toBeNull();
    app.player.episode = null;
    app.library.shows = {};
    app.library.episodes = {};
  });

  it('the episode section: a kept copy with its own thread never outweighs the show’s no', async () => {
    const reader = new FakeReader([sign(alice, 1, [['e', ROOT, '', 'root']], 'Reply')]);
    const { app } = await import('../src/lib/app.svelte.ts');
    app.library.shows = { [SHOW.key]: { ...SHOW, commentsOff: true } };
    app.library.episodes = { [SHOW.key]: [] };
    await render(reader, { episode: ep(GUID, { nostrThread: `nostr:${nip19.noteEncode(ROOT)}` }), denied: true });
    expect(document.querySelector('[data-key="comments-status"]')!.getAttribute('data-status')).toBe('publisher-off');
    expect(reader.asked).toHaveLength(0);
    app.library.shows = {};
    app.library.episodes = {};
  });

  it('Now Playing: a rolling feed that drops the episode and says no for the whole show stops it too', async () => {
    const reader = new HeldReader();
    useStore(reader);
    const { app } = await import('../src/lib/app.svelte.ts');
    const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
    const playing = ep();
    app.library.shows = { [SHOW.key]: SHOW };
    app.library.episodes = { [SHOW.key]: [playing] };
    app.player.episode = playing;
    app.player.show = SHOW;
    component = mount(NowPlaying, { target: document.body });
    flushSync();
    await settle(1);
    expect(reader.calls).toHaveLength(1);
    // The feed is read again: the playing episode has rolled off, and the channel says no.
    (current.store as Comments).notePublisher(SHOW.key, true);
    app.library.shows = { [SHOW.key]: { ...SHOW, commentsOff: true } };
    app.library.episodes = { [SHOW.key]: [ep('ffffffff-0000-4000-8000-000000000009')] };
    flushSync();
    await settle(1);
    expect(reader.calls[0]!.signal!.aborted).toBe(true);
    expect(document.querySelector('[data-key="np-comments"]')).toBeNull();
    expect(reader.calls).toHaveLength(1);
    app.player.episode = null;
    app.library.shows = {};
    app.library.episodes = {};
  });
});
