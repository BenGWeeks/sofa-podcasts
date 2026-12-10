/**
 * Comments from Nostr (read-only). Every relay here is a fake (FakeReader) and WebSocket is
 * stubbed to fail the test if anything tries to open one: nothing here reaches a relay.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import type { Filter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { Comments, FALLBACK_RELAYS, commentTarget, readRelays } from '../src/lib/comments.svelte.ts';
import { parseFeed } from '../src/lib/feed/parse.ts';
import {
  MAX_COMMENTS, MAX_NAME, MAX_TEXT, commentFilters, fetchComments, isCommentOn, parseProfile, plainComment, plainName,
  rootNoteId, safePicture, statedSats, toComment, type CommentTarget, type RelayReader,
} from '../src/lib/nostr/comments.ts';
import type { Episode, Show } from '../src/lib/types.ts';

const GUID = 'd98d189b-dc7b-45b1-8720-d4b98690f31f';
const SHOW_GUID = 'c90e609a-df1e-596a-bd5e-57bcc8aad6cc';
const ITEM = `podcast:item:guid:${GUID}`;
const FEED = `podcast:guid:${SHOW_GUID}`;
const NOW = 1_800_000_000;
const alice = generateSecretKey(), bob = generateSecretKey();

const sign = (key: Uint8Array, kind: number, tags: string[][], content: string, created_at = NOW - 60): Event =>
  finalizeEvent({ kind, tags, content, created_at }, key);

/** A relay that answers everything with all it has, as a careless or hostile one might. */
class FakeReader implements RelayReader {
  asked: { relays: string[]; filters: Filter[] }[] = [];
  released: string[][] = [];
  events: Event[];
  fail: boolean;
  constructor(events: Event[] = [], fail = false) { this.events = events; this.fail = fail; }
  async query(relays: string[], filters: Filter[]): Promise<Event[]> {
    this.asked.push({ relays, filters });
    if (this.fail) throw new Error('No relay answered');
    return filters.some((f) => f.kinds?.includes(0)) ? this.events.filter((e) => e.kind === 0) : this.events.filter((e) => e.kind !== 0);
  }
  release(relays: string[]): void { this.released.push(relays); }
}

const target: CommentTarget = { ids: [ITEM], showIds: [FEED] };

/** The component's store: swapped per test (see render). */
const current = vi.hoisted(() => ({ store: null as unknown as object }));
vi.mock('../src/ui/comments.ts', () => ({
  comments: new Proxy({}, { get: (_, key) => { const store = current.store as Record<PropertyKey, unknown>; const v = store[key]; return typeof v === 'function' ? v.bind(store) : v; } }),
}));

beforeAll(() => {
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('a test tried to reach a relay'); }));
});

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
    expect(isCommentOn(sign(alice, 1, [['I', ITEM]], 'Uppercase I is NIP-22 only'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 7, [['i', ITEM]], '+'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 9735, [['i', ITEM]], ''), target, NOW)).toBe(false);
  });

  it('leaves out an episode with the same guid on another show', () => {
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', 'podcast:guid:99999999-9999-4999-8999-999999999999']], 'Another show'), target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM], ['i', FEED]], 'This show'), target, NOW)).toBe(true);
  });

  it('a short guid only counts when the note names this show too', () => {
    const short: CommentTarget = { ids: ['podcast:item:guid:42'], showIds: [FEED], requireShow: true };
    expect(isCommentOn(sign(alice, 1, [['i', 'podcast:item:guid:42']], 'Which show?'), short, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', 'podcast:item:guid:42'], ['i', FEED]], 'This one'), short, NOW)).toBe(true);
  });

  it('refuses forged, altered and future-dated events', () => {
    const real = sign(alice, 1, [['i', ITEM]], 'Real');
    expect(isCommentOn({ ...real, content: 'Changed' }, target, NOW)).toBe(false);
    expect(isCommentOn({ ...real, pubkey: getPublicKey(bob) }, target, NOW)).toBe(false);
    expect(isCommentOn(sign(alice, 1, [['i', ITEM]], 'From the future', NOW + 3600), target, NOW)).toBe(false);
  });

  it('takes replies to the publisher’s root note (socialInteract)', () => {
    const root = 'b'.repeat(64);
    const thread: CommentTarget = { ids: [], rootId: root };
    expect(isCommentOn(sign(alice, 1, [['e', root, '', 'root']], 'Reply'), thread, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1111, [['E', root], ['K', '1'], ['e', root], ['k', '1']], 'Comment'), thread, NOW)).toBe(true);
    expect(isCommentOn(sign(alice, 1, [['e', 'c'.repeat(64)]], 'Elsewhere'), thread, NOW)).toBe(false);
  });

  it('asks the relays for the episode ids only: no author, no pubkey of the listener', () => {
    const filters = commentFilters({ ids: [ITEM], showIds: [FEED], rootId: 'b'.repeat(64) });
    expect(filters).toEqual([
      { kinds: [1, 1111], '#i': [ITEM], limit: MAX_COMMENTS },
      { kinds: [1111], '#I': [ITEM], limit: MAX_COMMENTS },
      { kinds: [1], '#e': ['b'.repeat(64)], limit: MAX_COMMENTS },
      { kinds: [1111], '#E': ['b'.repeat(64)], limit: MAX_COMMENTS },
    ]);
    for (const f of filters) expect(f.authors).toBeUndefined();
  });
});

describe('building the target from an episode', () => {
  const show = { key: 'https://example.com/feed.xml', feedUrl: 'https://example.com/feed.xml', title: 'The Example Hour', author: '', image: '', description: '', link: '', podcastGuid: SHOW_GUID } as Show;
  const episode = (guid: string, extra: Partial<Episode> = {}): Episode => ({ id: `${show.key}\u0001${guid}`, showKey: show.key, guid, title: 'Episode 7', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://cdn.example.com/7.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, ...extra });

  it('uses the episode guid as a NIP-73 id, and the show guid to rule out other shows', () => {
    expect(commentTarget(episode(GUID), show)).toEqual({ ids: [ITEM], showIds: [FEED] });
    expect(commentTarget(episode(GUID.toUpperCase()), show)!.ids).toEqual([`podcast:item:guid:${GUID.toUpperCase()}`, ITEM]);
  });

  it('asks nothing about a guid that may not be said in public', () => {
    // No guid: the app falls back to the audio address, which can carry a listener's token.
    expect(commentTarget(episode('https://cdn.example.com/7.mp3?token=abc123secret'), show)).toBeNull();
    expect(commentTarget(episode('https://private.example.com/feed/u/8f3k2j9d0s8a7f6g5h4/7'), show)).toBeNull();
  });

  it('a short guid needs the show guid, and is then held to it', () => {
    expect(commentTarget(episode('42'), { ...show, podcastGuid: undefined })).toBeNull();
    expect(commentTarget(episode('42'), show)).toEqual({ ids: ['podcast:item:guid:42'], showIds: [FEED], requireShow: true });
  });

  it('adds the socialInteract root note', () => {
    const id = 'ab'.repeat(32);
    expect(commentTarget(episode(GUID, { nostrThread: `nostr:${nip19.noteEncode(id)}` }), show)!.rootId).toBe(id);
  });
});

describe('socialInteract', () => {
  it('reads the episode’s nostr root note, lowest priority number first', () => {
    const feed = `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>
      <podcast:socialInteract protocol="nostr" uri="nostr:note1channelwide" />
      <item><title>One</title><guid>${GUID}</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/>
        <podcast:socialInteract protocol="activitypub" uri="https://example.social/@show/1" priority="1" />
        <podcast:socialInteract protocol="nostr" uri="nostr:second" priority="3" />
        <podcast:socialInteract protocol="Nostr" uri="nostr:first" priority="2" />
      </item>
      <item><title>Two</title><guid>two-guid-0000</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg" length="1"/></item>
    </channel></rss>`;
    const { episodes } = parseFeed(feed, 'https://example.com/feed.xml');
    expect(episodes.find((e) => e.title === 'One')!.nostrThread).toBe('nostr:first');
    // The show-wide thread is not about any one episode.
    expect(episodes.find((e) => e.title === 'Two')!.nostrThread).toBeUndefined();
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
  });

  it('reads a profile, plainly', () => {
    const p = sign(alice, 0, [], JSON.stringify({ name: 'alice', display_name: 'Alice\u0000 Example', picture: 'http://insecure.example.com/a.png' }));
    expect(parseProfile(p)).toEqual({ name: 'Alice Example', picture: '' });
    expect(parseProfile(sign(alice, 0, [], 'not json'))).toBeNull();
  });

  it('a note with nothing to say is left out, a bare boost is kept', () => {
    expect(toComment(sign(alice, 1, [['i', ITEM]], '  \u200B  '))).toBeNull();
    expect(toComment(sign(alice, 1, [['i', ITEM]], '', NOW))).toBeNull();
    expect(toComment(sign(alice, 1, [['i', ITEM], ['amount', '21000']], ''))).toMatchObject({ text: '', sats: 21 });
  });
});

describe('fetching', () => {
  it('keeps only this episode’s comments, newest first, with names, and releases the relays', async () => {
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
    expect(reader.released).toEqual([['wss://relay.example.com']]);
  });

  it('shows at most 50, and each event once', async () => {
    const many = Array.from({ length: 80 }, (_, i) => sign(alice, 1, [['i', ITEM]], `Comment ${i}`, NOW - i));
    const list = await fetchComments(target, { relays: ['wss://relay.example.com'], reader: new FakeReader([...many, ...many]), now: NOW });
    expect(list).toHaveLength(MAX_COMMENTS);
    expect(list[0]!.text).toBe('Comment 0');
    expect(new Set(list.map((c) => c.id)).size).toBe(MAX_COMMENTS);
  });

  it('reads from the app’s wss relays, else two public ones', () => {
    expect(readRelays(['wss://relay.example.com', 'ws://insecure.example.com', 'https://example.com', 'nonsense', 'wss://relay.example.com'])).toEqual(['wss://relay.example.com']);
    expect(readRelays([])).toEqual(FALLBACK_RELAYS);
    expect(FALLBACK_RELAYS.length).toBeLessThanOrEqual(2);
  });
});

describe('the store: the switch and the cache', () => {
  const show = { key: 'https://example.com/feed.xml', feedUrl: 'https://example.com/feed.xml', title: 'The Example Hour', author: '', image: '', description: '', link: '', podcastGuid: SHOW_GUID } as Show;
  const ep = (guid = GUID): Episode => ({ id: `${show.key}\u0001${guid}`, showKey: show.key, guid, title: 'Episode 7', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://cdn.example.com/7.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false });
  let storage: Map<string, string>;
  const store = (reader: RelayReader, now = () => NOW * 1000) => new Comments({
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
    relays: () => ['wss://relay.example.com'],
    reader,
    now,
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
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
    expect(c.for(ep(), show).status).toBe('off');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });

  it('looks each episode up once per session', async () => {
    const reader = new FakeReader([sign(alice, 1, [['i', ITEM]], 'Hi', Math.floor(Date.now() / 1000) - 60)]);
    const c = store(reader);
    const first = c.for(ep(), show);
    expect(first.status).toBe('loading');
    await settle(); await settle();
    expect(first.status).toBe('ready');
    expect(first.comments.map((x) => x.text)).toEqual(['Hi']);
    const asked = reader.asked.length;
    expect(c.for(ep(), show)).toBe(first);
    expect(reader.asked).toHaveLength(asked);
    c.for(ep('aaaaaaaa-0000-4000-8000-000000000000'), show);
    expect(reader.asked.length).toBeGreaterThan(asked);
  });

  it('a failure is quiet, and tried again a minute later', async () => {
    let now = NOW * 1000;
    const reader = new FakeReader([], true);
    const c = store(reader, () => now);
    const s = c.for(ep(), show);
    await settle();
    expect(s.status).toBe('failed');
    expect(c.for(ep(), show)).toBe(s);
    expect(reader.asked).toHaveLength(1);
    now += 61_000;
    reader.fail = false;
    expect(c.for(ep(), show).status).toBe('loading');
    expect(reader.asked).toHaveLength(2);
  });

  it('gives up after its deadline', async () => {
    vi.useFakeTimers();
    try {
      const c = new Comments({ storage: null, relays: () => [], reader: { query: () => new Promise<Event[]>(() => {}) }, deadlineMs: 1000 });
      const s = c.for(ep(), show);
      await vi.advanceTimersByTimeAsync(1001);
      expect(s.status).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('nothing safe to ask: no request', async () => {
    const reader = new FakeReader();
    const c = store(reader);
    expect(c.for({ ...ep('https://cdn.example.com/7.mp3?token=abc123secret') }, show).status).toBe('unavailable');
    await settle();
    expect(reader.asked).toHaveLength(0);
  });
});

describe('on screen', () => {
  let component: Record<string, unknown> | undefined;
  afterEach(() => { if (component) void unmount(component); component = undefined; document.body.innerHTML = ''; });

  async function render(events: Event[], { fail = false, enabled = true } = {}) {
    const reader = new FakeReader(events, fail);
    const store = new Comments({ storage: null, relays: () => ['wss://relay.example.com'], reader });
    store.setEnabled(enabled);
    current.store = store;
    const Part = (await import('../src/ui/parts/Comments.svelte')).default;
    const show = { key: 'https://example.com/feed.xml', feedUrl: 'https://example.com/feed.xml', title: 'Show', author: '', image: '', description: '', link: '', podcastGuid: SHOW_GUID } as Show;
    const episode = { id: 'x', showKey: show.key, guid: GUID, title: 'Episode', description: '', pubDate: 0, duration: 1, enclosure: { url: 'https://cdn.example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
    component = mount(Part, { target: document.body, props: { episode, show } });
    flushSync();
    for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); }
    return reader;
  }

  it('lists the comments as focusable rows, with the count, as plain text', async () => {
    const now = Math.floor(Date.now() / 1000);
    await render([
      sign(alice, 1, [['i', ITEM]], 'Boosted “Episode” with 2,100 sats\n\n<b>bold?</b> https://example.com', now - 120),
      sign(bob, 1111, [['I', ITEM], ['i', ITEM]], 'Nice one', now - 7200),
    ]);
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
    await render([]);
    expect(document.querySelector('[data-key="comments-none"]')!.textContent).toBe('No comments yet');
    void unmount(component!); component = undefined; document.body.innerHTML = '';
    await render([], { fail: true });
    expect(document.querySelector('[data-key="comments-failed"]')).not.toBeNull();
  });

  it('switched off: shows nothing and asks nothing', async () => {
    const reader = await render([sign(alice, 1, [['i', ITEM]], 'Hi')], { enabled: false });
    expect(document.querySelector('.comments')).toBeNull();
    expect(reader.asked).toHaveLength(0);
  });
});
