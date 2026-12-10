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
import { Comments, FALLBACK_RELAYS, commentTarget, readRelays } from '../src/lib/comments.svelte.ts';
import { parseFeed } from '../src/lib/feed/parse.ts';
import type { KV } from '../src/lib/kv.ts';
import {
  MAX_COMMENTS, MAX_EVENTS_PER_RELAY, MAX_NAME, MAX_TEXT, SocketReader, abortError, commentFilters, fetchComments, isCommentOn,
  parseProfile, plainComment, plainName, rootNoteId, safePicture, statedSats, toComment,
  type CommentTarget, type QueryOptions, type RelayReader,
} from '../src/lib/nostr/comments.ts';
import type { Episode, Show } from '../src/lib/types.ts';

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

const sign = (key: Uint8Array, kind: number, tags: string[][], content: string, created_at = NOW - 60): Event =>
  finalizeEvent({ kind, tags, content, created_at }, key);
const settle = async (times = 6) => { for (let i = 0; i < times; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); } };

/** A relay that answers everything with all it has, as a careless or hostile one might. */
class FakeReader implements RelayReader {
  asked: { relays: string[]; filters: Filter[]; options: QueryOptions }[] = [];
  events: Event[];
  fail: boolean;
  constructor(events: Event[] = [], fail = false) { this.events = events; this.fail = fail; }
  async query(relays: string[], filters: Filter[], options: QueryOptions): Promise<Event[]> {
    this.asked.push({ relays, filters, options });
    if (this.fail) throw new Error('No relay answered');
    return filters.some((f) => f.kinds?.includes(0)) ? this.events.filter((e) => e.kind === 0) : this.events.filter((e) => e.kind !== 0);
  }
}

/** A relay that answers only when told to; aborting rejects at once, as SocketReader does. */
class HeldReader implements RelayReader {
  calls: { filters: Filter[]; signal?: AbortSignal; answer: (events: Event[]) => void }[] = [];
  query(_relays: string[], filters: Filter[], { signal }: QueryOptions): Promise<Event[]> {
    return new Promise((resolve, reject) => {
      this.calls.push({ filters, signal, answer: resolve });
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
  it('takes kind 1 notes and kind 1111 comments that carry the episode id', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['k', 'podcast:item:guid']], 'Great episode'), target, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['i', ITEM], ['k', 'podcast:item:guid']], 'Loved it'), target, NOW)).toBe(true);
    // A reply to a comment keeps the root I, not the lowercase i.
    expect(isCommentOn(sign(bob, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['e', 'a'.repeat(64)], ['k', '1111']], 'Agreed'), target, NOW)).toBe(true);
  });

  it('leaves out other episodes, the show as a whole, and other kinds', () => {
    const other = 'podcast:item:guid:11111111-2222-3333-4444-555555555555';
    expect(isCommentOn(sign(alice, 1, [['i', other]], 'Other episode'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', FEED]], 'About the show'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['r', ITEM], ['t', ITEM]], 'Not an i tag'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', `${ITEM}x`]], 'Longer id'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM.toUpperCase()]], 'Not asked for'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['I', ITEM]], 'Uppercase I is NIP-22 only'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 7, [['i', ITEM]], '+'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 9735, [['i', ITEM]], ''), target, NOW)).toBe(false);
  });

  it('leaves out any note that names another show, even with this one', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', OTHER_SHOW]], 'Another show'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', FEED], ['i', OTHER_SHOW]], 'Both'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', FEED.toUpperCase().replace('PODCAST:GUID:', 'podcast:guid:')]], 'This show, upper case'), target, NOW)).toBe(true);
  });

  it('a guid that is not unique only counts when the note names this show too', () => {
    const opaque: CommentTarget = { ids: ['podcast:item:guid:episode-001'], showIds: [FEED], requireShow: true };
    expect(isCommentOn(sign(alice, 1, [['i', 'podcast:item:guid:episode-001']], 'Which show?'), opaque, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', 'podcast:item:guid:episode-001'], ['i', FEED]], 'This one'), opaque, NOW)).toBe(true);
  });

  it('refuses forged, altered and future-dated events (more than five minutes ahead)', () => {
    const real = sign(alice, 1, [['i', ITEM]], 'Real');
    expect(isCommentOn({ ...real, content: 'Changed' }, target, NOW)).toBe(false);
    expect(isCommentOn({ ...real, pubkey: getPublicKey(bob) }, target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM]], 'Six minutes ahead', NOW + 360), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM]], 'Four minutes ahead', NOW + 240), target, NOW)).toBe(true);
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
  it('a UUID guid, as written and in lower case; the show guid to rule out other shows', () => {
    expect(commentTarget(ep(GUID), SHOW)).toEqual({ ids: [ITEM], showIds: [FEED] });
    expect(commentTarget(ep(GUID.toUpperCase()), SHOW)!.ids).toEqual([`podcast:item:guid:${GUID.toUpperCase()}`, ITEM]);
  });

  it('an opaque guid keeps its case, has no alias, and needs the show named', () => {
    expect(commentTarget(ep('Episode-ABC-001'), SHOW)).toEqual({ ids: ['podcast:item:guid:Episode-ABC-001'], showIds: [FEED], requireShow: true });
    expect(commentTarget(ep('Episode-ABC-001'), { ...SHOW, podcastGuid: undefined })).toBeNull();
  });

  it('a web address on the show’s own site is unique enough; on another site it is not', () => {
    expect(commentTarget(ep('https://www.example.com/episodes/7'), { ...SHOW, podcastGuid: undefined })).toEqual({ ids: ['podcast:item:guid:https://www.example.com/episodes/7'] });
    expect(commentTarget(ep('https://elsewhere.example.net/episodes/7'), { ...SHOW, podcastGuid: undefined })).toBeNull();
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

  it('protocol="disabled" turns comments off, for an episode or the whole show', () => {
    const one = parsed(feed('', item('One', '<podcast:socialInteract protocol="disabled" />') + item('Two')));
    expect(one.One!.commentsOff).toBe(true);
    expect(one.Two!.commentsOff).toBeUndefined();
    const all = parsed(feed('<podcast:socialInteract protocol="disabled" />', item('One') + item('Two', '<podcast:socialInteract protocol="nostr" uri="nostr:own" />')));
    expect(all.One!.commentsOff).toBe(true);
    expect(all.Two!.commentsOff).toBeUndefined(); // the episode's own says otherwise
    expect(all.Two!.nostrThread).toBe('nostr:own');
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
    expect(plainComment('a\u0000b\u0007c‮d⁦e​f﻿g')).toBe('abcdefg');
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
    expect(plainName('  Alice\n‮evil  ')).toBe('Alice evil');
    expect([...plainName('n'.repeat(200))]).toHaveLength(MAX_NAME);
    expect(plainName(42)).toBe('');
    expect(safePicture('https://images.example.com/a.png')).toBe('https://images.example.com/a.png');
    for (const bad of ['http://images.example.com/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://user:pw@example.com/a.png', '//example.com/a.png', `https://example.com/${'a'.repeat(2000)}`, 7]) expect(safePicture(bad), String(bad)).toBe('');
  });

  it('reads a profile, plainly', () => {
    const p = sign(alice, 0, [], JSON.stringify({ name: 'alice', display_name: 'Alice\u0000 Example', picture: 'http://insecure.example.com/a.png' }));
    expect(parseProfile(p)).toEqual({ name: 'Alice Example', picture: '' });
    expect(parseProfile(sign(alice, 0, [], 'not json'))).toBeNull();
  });

  it('a note with nothing to say is left out, a bare boost is kept', () => {
    expect(toComment(sign(alice, 1, [['i', ITEM]], '  ​  '))).toBeNull();
    expect(toComment(sign(alice, 1, [['i', ITEM], ['amount', '21000']], ''))).toMatchObject({ text: '', sats: 21 });
  });
});

describe('the relay connection (SocketReader, on a fake socket)', () => {
  const filters = commentFilters(target);
  const ev = (n: number) => sign(alice, 1, [['i', ITEM]], `Comment ${n}`, NOW - n);

  it('sends one REQ with the filters only, and closes on EOSE', async () => {
    const answer = socketReader().query(['wss://a.example', 'wss://b.example'], filters, { maxWaitMs: 1000 });
    const [a, b] = FakeSocket.all;
    a!.open(); b!.open();
    expect(a!.sent[0]).toEqual(['REQ', a!.sub, ...filters]);
    a!.emit(['EVENT', a!.sub, ev(1)]);
    a!.emit(['EVENT', 'someone-else', ev(2)]);
    a!.emit(['EOSE', a!.sub]);
    b!.emit(['EOSE', b!.sub]);
    expect((await answer).map((e) => e.content)).toEqual(['Comment 1']);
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
    expect(await answer).toHaveLength(MAX_EVENTS_PER_RELAY);

    const big = socketReader().query(['wss://b.example', 'wss://c.example'], filters, { maxWaitMs: 1000, maxChars: 50_000 });
    const [, b, c] = FakeSocket.all;
    b!.open(); c!.open();
    const parse = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 1000 && !b!.closed; i++) b!.emit(raw(b!.sub));
    expect(b!.closed && c!.closed).toBe(true);
    expect((await big).length).toBeLessThanOrEqual(Math.floor(50_000 / raw(b!.sub).length));
    expect((await big).length).toBeLessThan(MAX_EVENTS_PER_RELAY);
    // One message over the limit is dropped without being parsed.
    parse.mockClear();
    const huge = socketReader().query(['wss://d.example'], filters, { maxWaitMs: 1000 });
    const d = FakeSocket.all.at(-1)!;
    d.open();
    d.emit(JSON.stringify(['EVENT', d.sub, { ...one, content: 'x'.repeat(100_000) }]));
    expect(parse.mock.calls.some(([text]) => typeof text === 'string' && text.length > 64_000)).toBe(false);
    parse.mockRestore();
    d.emit(['EOSE', d.sub]);
    expect(await huge).toEqual([]);
  });

  it('abort closes every connection at once', async () => {
    const stop = new AbortController();
    const answer = socketReader().query(['wss://a.example', 'wss://b.example'], filters, { maxWaitMs: 60_000, signal: stop.signal });
    FakeSocket.all[0]!.open();
    stop.abort();
    await expect(answer).rejects.toThrow();
    expect(FakeSocket.all.every((s) => s.closed)).toBe(true);
  });

  it('no relay answering is a failure; a slow one is cut off at the wait', async () => {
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
      expect(await slow).toHaveLength(1);
      expect(b.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('fetching', () => {
  it('keeps only this episode’s comments, newest first, with names', async () => {
    const reader = new FakeReader([
      sign(alice, 1, [['i', ITEM]], 'First', NOW - 300),
      sign(bob, 1111, [['I', ITEM], ['K', 'podcast:item:guid'], ['i', ITEM], ['k', 'podcast:item:guid']], 'Second', NOW - 100),
      sign(bob, 1, [['i', 'podcast:item:guid:another']], 'Not this one', NOW - 50),
      sign(alice, 0, [], JSON.stringify({ name: 'Alice', picture: 'https://images.example.com/alice.png' }), NOW - 1000),
    ]);
    const list = await fetchComments(target, { relays: ['wss://relay.example.com'], reader, now: NOW });
    expect(list.map((c) => c.text)).toEqual(['Second', 'First']);
    expect(list[1]!.author).toEqual({ name: 'Alice', picture: 'https://images.example.com/alice.png' });
    expect(list[0]!.author.name).toMatch(/^npub1.{5}…/); // no profile: a short key
    // Profiles are asked for the commenters only.
    expect(reader.asked[1]!.filters).toEqual([{ kinds: [0], authors: [getPublicKey(bob), getPublicKey(alice)], limit: 4 }]);
  });

  it('a profile from the future is not believed', async () => {
    const reader = new FakeReader([
      sign(alice, 1, [['i', ITEM]], 'Hi'),
      sign(alice, 0, [], JSON.stringify({ name: 'Real Alice' }), NOW - 1000),
      sign(alice, 0, [], JSON.stringify({ name: 'Tomorrow Alice' }), NOW + 86_400),
    ]);
    const [c] = await fetchComments(target, { relays: ['wss://relay.example.com'], reader, now: NOW });
    expect(c!.author.name).toBe('Real Alice');
  });

  it('shows at most 50, and each event once', async () => {
    const many = Array.from({ length: 80 }, (_, i) => sign(alice, 1, [['i', ITEM]], `Comment ${i}`, NOW - i));
    const list = await fetchComments(target, { relays: ['wss://relay.example.com'], reader: new FakeReader([...many, ...many]), now: NOW });
    expect(list).toHaveLength(MAX_COMMENTS);
    expect(list[0]!.text).toBe('Comment 0');
    expect(new Set(list.map((c) => c.id)).size).toBe(MAX_COMMENTS);
  });

  it('aborted after the comments came: the profiles are never asked for', async () => {
    const reader = new HeldReader(), stop = new AbortController();
    const answer = fetchComments(target, { relays: ['wss://relay.example.com'], reader, now: NOW, signal: stop.signal });
    await settle(1);
    stop.abort();
    reader.calls[0]!.answer([sign(alice, 1, [['i', ITEM]], 'Hi')]);
    await expect(answer).rejects.toThrow();
    await settle();
    expect(reader.calls).toHaveLength(1);
  });

  it('reads from the app’s wss relays, else two public ones', () => {
    expect(readRelays(['wss://relay.example.com', 'ws://insecure.example.com', 'https://example.com', 'nonsense', 'wss://relay.example.com'])).toEqual(['wss://relay.example.com']);
    expect(readRelays([])).toEqual(FALLBACK_RELAYS);
    expect(FALLBACK_RELAYS.length).toBeLessThanOrEqual(2);
  });
});

describe('the store: which shows, the switch, the cache, stopping', () => {
  let storage: Map<string, string>;
  const store = (reader: RelayReader, now = () => NOW * 1000, deadlineMs?: number) => {
    const c = new Comments({
      storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
      relays: () => ['wss://relay.example.com'],
      reader,
      now,
      deadlineMs,
    });
    c.markListed(SHOW.key, 'podcastindex');
    return c;
  };
  beforeEach(() => { storage = new Map(); });

  it('is on by default, and remembers being switched off', () => {
    const c = store(new FakeReader());
    expect(c.enabled).toBe(true);
    c.setEnabled(false);
    expect(store(new FakeReader()).enabled).toBe(false);
    c.setEnabled(true);
    expect(store(new FakeReader()).enabled).toBe(true);
  });

  it('off: no request at all', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', ITEM]], 'Hi')]);
    const c = store(reader);
    c.setEnabled(false);
    expect(c.open(ep(), SHOW).state.status).toBe('off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('a show added by address (OPML, typed) is off: a paid feed’s token in its guid is never sent', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    const paid = { ...SHOW, key: 'https://members.example.com/feed/membertoken', feedUrl: 'https://members.example.com/feed/membertoken', podcastGuid: undefined } as Show;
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
    expect(JSON.parse(storage.get('sofa-podcasts:comments')!)).toMatchObject({ listed: { [SHOW.key]: 'podcastindex' }, shows: { [paid.key]: true } });
  });

  it('the publisher’s no: nothing is asked', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    expect(c.open(ep(GUID, { commentsOff: true }), SHOW).state.status).toBe('publisher-off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('looks each episode up once per session', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', ITEM]], 'Hi')]);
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
    now += 61_000;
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
    reader.calls[0]!.answer([sign(alice, 1, [['i', ITEM]], 'Late')]);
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
    reader.calls[1]!.answer([sign(alice, 1, [['i', `podcast:item:guid:${other}`]], 'Second episode')]);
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

  it('directory shows are remembered', () => {
    store(new FakeReader());
    const again = new Comments({ storage: { getItem: (k) => storage.get(k) ?? null, setItem: () => {} }, relays: () => [], reader: new FakeReader() });
    expect(again.isListed(SHOW.key)).toBe(true);
    expect(again.isListed('https://typed.example.com/feed')).toBe(false);
  });
});

describe('on screen', () => {
  let component: Record<string, unknown> | undefined;
  afterEach(() => { if (component) void unmount(component); component = undefined; document.body.innerHTML = ''; });

  function useStore(reader: RelayReader, { enabled = true, listed = true } = {}) {
    const store = new Comments({ storage: null, relays: () => ['wss://relay.example.com'], reader });
    if (listed) store.markListed(SHOW.key, 'itunes');
    store.setEnabled(enabled);
    current.store = store;
    return store;
  }

  async function render(reader: RelayReader, options: { enabled?: boolean; listed?: boolean; focus?: boolean; episode?: Episode } = {}) {
    useStore(reader, options);
    const Part = (await import('../src/ui/parts/Comments.svelte')).default;
    component = mount(Part, { target: document.body, props: { episode: options.episode ?? ep(), show: SHOW, focus: options.focus ?? false } });
    flushSync();
    await settle();
  }
  const statusText = () => document.querySelector('[data-key="comments-status"]')?.textContent;

  it('lists the comments as focusable rows, with the count, as plain text', async () => {
    const now = Math.floor(Date.now() / 1000);
    await render(new FakeReader([
      sign(alice, 1, [['i', ITEM]], 'Boosted “Episode” with 2,100 sats\n\n<b>bold?</b> https://example.com', now - 120),
      sign(bob, 1111, [['I', ITEM], ['i', ITEM]], 'Nice one', now - 7200),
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

  it('says when there are none, and fails quietly', async () => {
    await render(new FakeReader([]));
    expect(statusText()).toBe('No comments yet');
    void unmount(component!); component = undefined; document.body.innerHTML = '';
    await render(new FakeReader([], true));
    expect(statusText()).toBe('Couldn’t reach Nostr just now.');
  });

  it('a show added by address, and the publisher’s no, say so and ask nothing', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', ITEM]], 'Hi')]);
    await render(reader, { listed: false });
    expect(statusText()).toBe('Comments are off for shows added by address. Turn on in the show’s page.');
    void unmount(component!); component = undefined; document.body.innerHTML = '';
    await render(reader, { episode: ep(GUID, { commentsOff: true }) });
    expect(statusText()).toBe('The publisher has turned comments off for this episode.');
    expect(reader.asked).toHaveLength(0);
  });

  it('switched off: shows nothing and asks nothing', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', ITEM]], 'Hi')]);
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
    reader.calls[0]!.answer([sign(alice, 1, [['i', ITEM]], 'Late')]);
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
    reader.calls[0]!.answer([sign(alice, 1, [['i', ITEM]], 'Hi')]);
    await settle();
    reader.calls[1]?.answer([]);
    await settle();
    expect(button().disabled).toBe(false);
    expect(button().textContent).toContain('Comments (1)');
    app.player.episode = null;
  });
});
