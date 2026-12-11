/**
 * Home's rows from Nostr: what is read (bounded, signature-checked), what is asked of whom, and
 * what is shown. A pretend relay reader and a pretend Podcast Index: nothing here reaches either.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Filter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { ACTIVITY_WINDOW_S, MAX_ACTIVITY, MAX_FOLLOWS, aboutEpisode, activityFilters, fetchActivity, fetchFollows, nothingToRead, podcastNote } from '../src/lib/nostr/activity.ts';
import { NOSTR_HOME_DEADLINE_MS, NostrHome, ROW_SIZE, SHOW_UNMAPPED_NOTES, realTitle, type NostrHomeDeps } from '../src/lib/nostr-home.svelte.ts';
import { localFinder, sameItemGuid, type LocalShow } from '../src/lib/nostr-local.ts';
import { watch } from './watch.svelte.ts';
import type { Episode, Show } from '../src/lib/types.ts';
import type { QueryOptions, QueryResult, RelayReader } from '../src/lib/nostr/comments.ts';
import { BY_GUID_MAX_BYTES, Discovery } from '../server/discovery.ts';
import { cappedText } from '../server/api.ts';
import type { GuidEpisode } from '../shared/api.ts';

const NOW = 1_765_000_000;
const SHOW_A = 'aaaaaaaa-1111-5111-8111-111111111111', SHOW_B = 'bbbbbbbb-2222-5222-8222-222222222222';
const people = Array.from({ length: 4 }, () => generateSecretKey());
const ME = generateSecretKey(), MY_KEY = getPublicKey(ME);
const note = (key: Uint8Array, show: string, item: string, at = NOW - 600, kind = 1, extra: string[][] = []) =>
  finalizeEvent({ kind, created_at: at, tags: [['k', 'podcast:item:guid'], ['i', `podcast:item:guid:${item}`], ['i', `podcast:guid:${show}`], ...extra], content: 'Great episode https://example.com <b>x</b>' }, key);

class FakeReader implements RelayReader {
  asked: { relays: string[]; filters: Filter[]; options: QueryOptions }[] = [];
  answer: (filters: Filter[]) => Event[];
  complete: boolean;
  constructor(answer: (filters: Filter[]) => Event[], complete = true) { this.answer = answer; this.complete = complete; }
  async query(relays: string[], filters: Filter[], options: QueryOptions): Promise<QueryResult> {
    this.asked.push({ relays, filters, options });
    return { events: this.answer(filters), complete: this.complete };
  }
}

describe('notes about episodes', () => {
  it('name one episode and its show (a UUID), or none', () => {
    expect(aboutEpisode(note(people[0]!, SHOW_A, 'ep-1'))).toEqual({ showGuid: SHOW_A, itemGuid: 'ep-1' });
    expect(aboutEpisode({ tags: [['i', 'podcast:item:guid:x']] })).toBeNull(); // no show
    expect(aboutEpisode({ tags: [['i', 'podcast:item:guid:x'], ['i', 'podcast:guid:not-a-uuid']] })).toBeNull();
    expect(aboutEpisode({ tags: [['i', 'podcast:item:guid:x'], ['i', 'podcast:item:guid:y'], ['i', `podcast:guid:${SHOW_A}`]] })).toBeNull(); // two episodes
    expect(aboutEpisode({ tags: [['I', 'podcast:item:guid:x'], ['i', `podcast:guid:${SHOW_A.toUpperCase()}`]] })).toEqual({ showGuid: SHOW_A, itemGuid: 'x' });
  });

  it('are asked for by kind and k tag, recent only, by the follows when given', () => {
    expect(activityFilters()).toEqual([{ kinds: [1, 1111], '#k': ['podcast:item:guid'], limit: 150 }, { kinds: [1111], '#K': ['podcast:item:guid'], limit: 150 }]);
    expect(activityFilters(['p'], 10, 5)[0]).toEqual({ kinds: [1, 1111], '#k': ['podcast:item:guid'], limit: 10, authors: ['p'], since: 5 });
  });

  it('are counted per episode, each once, newest activity first; forged, future, old and stray notes left out', async () => {
    const events = [
      note(people[0]!, SHOW_A, 'ep-1', NOW - 900),
      note(people[1]!, SHOW_A, 'ep-1', NOW - 100),
      note(people[1]!, SHOW_B, 'ep-9', NOW - 300),
      { ...note(people[2]!, SHOW_B, 'ep-9', NOW - 50), sig: 'f'.repeat(128) }, // forged
      note(people[2]!, SHOW_B, 'ep-7', NOW + 3600), // from the future
      note(people[2]!, SHOW_B, 'ep-6', NOW - ACTIVITY_WINDOW_S - 10), // too old
      note(people[3]!, SHOW_A, 'ep-2', NOW - 10, 7), // a reaction, not a note
    ];
    const reader = new FakeReader(() => [...events, events[0]!]); // a second copy from another relay
    const got = await fetchActivity({ relays: ['wss://a', 'wss://b'], reader, now: NOW });
    expect(got.map((a) => [a.itemGuid, a.count, a.people.length])).toEqual([['ep-1', 2, 2], ['ep-9', 1, 1]]);
    // Each keeps its newest note, as plain text (the forged one's words never count).
    expect(got[0]!.note).toEqual({ pubkey: getPublicKey(people[1]!), text: 'Great episode https://example.com <b>x</b>', at: NOW - 100 });
    expect(got[1]!.note!.at).toBe(NOW - 300);
    expect(reader.asked[0]!.options).toMatchObject({ maxEventsPerRelay: 300, maxChars: 2_000_000 });
    expect(reader.asked[0]!.filters[0]!.since).toBe(NOW - ACTIVITY_WINDOW_S);
  });

  it('must say they are about a podcast episode (k, or K on kind 1111), whatever a relay sends', async () => {
    const untagged = finalizeEvent({ kind: 1, created_at: NOW - 60, tags: [['i', 'podcast:item:guid:ep-3'], ['i', `podcast:guid:${SHOW_A}`]], content: 'x' }, people[0]!);
    const bigK = finalizeEvent({ kind: 1111, created_at: NOW - 60, tags: [['K', 'podcast:item:guid'], ['I', 'podcast:item:guid:ep-4'], ['i', `podcast:guid:${SHOW_A}`]], content: 'x' }, people[1]!);
    const bigKOnNote = finalizeEvent({ kind: 1, created_at: NOW - 60, tags: [['K', 'podcast:item:guid'], ['i', 'podcast:item:guid:ep-5'], ['i', `podcast:guid:${SHOW_A}`]], content: 'x' }, people[2]!);
    expect([podcastNote(untagged), podcastNote(bigK), podcastNote(bigKOnNote)]).toEqual([false, true, false]);
    const got = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => [untagged, bigK, bigKOnNote]), now: NOW });
    expect(got.map((a) => a.itemGuid)).toEqual(['ep-4']);
  });

  it('keep the newest note that says something, cleaned as comments are', async () => {
    const say = (key: Uint8Array, content: string, at: number) => finalizeEvent({ kind: 1, created_at: at, tags: [['k', 'podcast:item:guid'], ['i', 'podcast:item:guid:ep-1'], ['i', `podcast:guid:${SHOW_A}`]], content }, key);
    const events = [say(people[0]!, '  \u200b ', NOW - 10), say(people[1]!, 'Loved it\u0007\r\nso good', NOW - 20), say(people[2]!, 'older', NOW - 30)];
    const [got] = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => events), now: NOW });
    expect(got!.count).toBe(3);
    expect(got!.note).toEqual({ pubkey: getPublicKey(people[1]!), text: 'Loved it\nso good', at: NOW - 20 });
  });

  it('an episode guid is trimmed; a note that is only links is no note to show', async () => {
    const tagged = (content: string, item: string, at: number, key = people[0]!) => finalizeEvent({ kind: 1, created_at: at, tags: [['k', 'podcast:item:guid'], ['i', `podcast:item:guid:${item}`], ['i', `podcast:guid:${SHOW_A}`]], content }, key);
    const events = [tagged('https://example.com/a  nostr:npub1qqqqqqqq', ' ep-1 ', NOW - 10), tagged('nostr:nevent1abc', 'ep-2', NOW - 20), tagged('Worth it https://example.com', 'ep-2', NOW - 30, people[1]!)];
    const got = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => events), now: NOW });
    expect(got.map((a) => [a.itemGuid, a.count, a.note?.text])).toEqual([['ep-1', 1, undefined], ['ep-2', 2, 'Worth it https://example.com']]);
    expect([sameItemGuid('ep-1', 'ep-1'), sameItemGuid('ep-1', 'EP-1'), sameItemGuid(SHOW_A, SHOW_A.toUpperCase())]).toEqual([true, false, true]);
  });

  it('“nothing to read” is one pass over the text: a long run of link starts with a word after it is quick (no backtracking)', () => {
    const t = performance.now();
    expect(nothingToRead(`x ${'https://'.repeat(5000)}`)).toBe(false);
    expect(nothingToRead(`${'https://'.repeat(5000)} x`)).toBe(true); // the x is past what the card shows
    expect(nothingToRead('https://'.repeat(5000))).toBe(true);
    expect(performance.now() - t).toBeLessThan(50);
  });

  it('“nothing to read” judges what the card shows: invisible and control characters out, no words at all counts', async () => {
    expect([
      nothingToRead('\u200bhttps://example.com/a'), // a zero-width space in front of a link
      nothingToRead('https://a.example \u200b\ufeff nostr:npub1x\n'),
      nothingToRead('https://exa\u0007mple.com/a'), // a control character inside a link: shown as one link
      nothingToRead('\u200d'), nothingToRead('\u200b'), nothingToRead(''), // no words at all
      nothingToRead('see https://a.example'), nothingToRead('HTTPS://A.EXAMPLE'), nothingToRead('a\u0007b'),
      nothingToRead('\ufe0f'), nothingToRead('\u{e0100}\u3164'), nothingToRead('\ufe0f https://a.example'), // variation selectors, a filler: invisible
      // Words past what the card shows don't count: plainComment's character cut, and its input cut.
      nothingToRead(`https://example.com/${'a'.repeat(700)} great show`), nothingToRead(`https://example.com/${'a'.repeat(3000)} great show`),
      nothingToRead(`${'https://a.example '.repeat(40)}https://b.example great`), // cut mid-link: "htt…" or the like
      nothingToRead(`great ${'https://example.com/'.repeat(10)}`),
      nothingToRead('nostr:npub1qqqqqqqqqq https://a.example'), nothingToRead('npub1 is my key'), // shown as "npub1qqqqqq…": a link
    ]).toEqual([true, true, true, true, true, true, false, true, false, true, true, true, true, true, true, false, true, false]);
    const say = (content: string, item: string) => finalizeEvent({ kind: 1, created_at: NOW - 10, tags: [['k', 'podcast:item:guid'], ['i', `podcast:item:guid:${item}`], ['i', `podcast:guid:${SHOW_A}`]], content }, people[0]!);
    const got = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => [say('\u200bhttps://example.com/a', 'ep-1'), say('https://exa\u0007mple.com/a', 'ep-2'), say('\u200d', 'ep-3')]), now: NOW });
    expect(got.map((a) => [a.itemGuid, a.count, a.note])).toEqual([['ep-1', 1, undefined], ['ep-2', 1, undefined], ['ep-3', 1, undefined]]);
    const more = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => [say('\ufe0f', 'ep-4'), say(`https://example.com/${'a'.repeat(3000)} great show`, 'ep-5')]), now: NOW });
    expect(more.map((a) => [a.itemGuid, a.note])).toEqual([['ep-4', undefined], ['ep-5', undefined]]);
  });

  it('only wanted shows count, before the cap and before any signature is checked', async () => {
    const others = Array.from({ length: 20 }, (_, i) => note(people[i % 4]!, SHOW_B, `b-${i}`, NOW - i));
    const mine = { ...note(people[0]!, SHOW_A, 'ep-1', NOW - 500), sig: 'f'.repeat(128) }; // forged: the check must still run on it
    const real = note(people[1]!, SHOW_A, 'ep-2', NOW - 600);
    const got = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => [...others, mine, real]), now: NOW, wanted: (g) => g === SHOW_A });
    expect(got.map((a) => a.itemGuid)).toEqual(['ep-2']);
  });

  it('are capped: at most a dozen episodes', async () => {
    const events = Array.from({ length: 30 }, (_, i) => note(people[i % 4]!, SHOW_A, `ep-${i}`, NOW - i));
    const got = await fetchActivity({ relays: ['wss://a'], reader: new FakeReader(() => events), now: NOW });
    expect(got).toHaveLength(MAX_ACTIVITY);
    expect(got[0]!.itemGuid).toBe('ep-0');
  });

  it('by the follows: only theirs count, whatever a relay sends', async () => {
    const friend = getPublicKey(people[0]!);
    const reader = new FakeReader(() => [note(people[0]!, SHOW_A, 'ep-1'), note(people[1]!, SHOW_A, 'ep-2')]);
    const got = await fetchActivity({ relays: ['wss://a'], reader, now: NOW, authors: [friend] });
    expect(got.map((a) => a.itemGuid)).toEqual(['ep-1']);
    expect(reader.asked[0]!.filters.every((f) => JSON.stringify(f.authors) === JSON.stringify([friend]))).toBe(true);
  });
});

describe('the follow list', () => {
  const list = (key: Uint8Array, follows: string[], at = NOW - 60) => finalizeEvent({ kind: 3, created_at: at, tags: follows.map((p) => ['p', p]), content: '' }, key);

  it('is the newest signed one: their follows, without themselves, at most a few hundred', async () => {
    const many = Array.from({ length: MAX_FOLLOWS + 50 }, (_, i) => i.toString(16).padStart(64, '0'));
    const reader = new FakeReader(() => [list(ME, ['a'.repeat(64)], NOW - 900), list(ME, [MY_KEY, ...many, 'nonsense']), { ...list(ME, ['c'.repeat(64)], NOW - 10), sig: 'f'.repeat(128) }]);
    const got = await fetchFollows(MY_KEY, { relays: ['wss://mine'], reader, now: NOW });
    expect(got).toHaveLength(MAX_FOLLOWS);
    expect(got).not.toContain(MY_KEY);
    expect(got.at(-1)).toBe(many.at(-1));
    expect(reader.asked[0]!.filters).toEqual([{ kinds: [3], authors: [MY_KEY], limit: 1 }]);
    expect(reader.asked[0]!.options.maxMessageChars).toBe(256_000);
  });

  it('none: no follows; no relay finished: a failure, not "none"', async () => {
    expect(await fetchFollows(MY_KEY, { relays: ['wss://mine'], reader: new FakeReader(() => []), now: NOW })).toEqual([]);
    await expect(fetchFollows(MY_KEY, { relays: ['wss://mine'], reader: new FakeReader(() => [], false), now: NOW })).rejects.toThrow();
  });
});

describe('the rows', () => {
  const friend = people[0]!, FRIEND = getPublicKey(friend);
  const resolved = (showGuid: string, item: string): GuidEpisode => ({ show: { feedUrl: `https://feeds.example.com/${showGuid.slice(0, 4)}`, title: `Show ${showGuid.slice(0, 4)}`, author: '', image: 'https://img.example.com/a.jpg', source: 'podcastindex', podcastGuid: showGuid }, episode: { guid: item, title: `Episode ${item}` } });
  const show = (guid: string | undefined, key = `https://private.example.com/${guid?.slice(0, 4)}`, more: Partial<Show> = {}): Show => ({ key, feedUrl: key, title: `Mine ${guid?.slice(0, 4)}`, author: '', image: 'https://img.example.com/mine.jpg', description: '', link: '', ...(guid ? { podcastGuid: guid } : {}), ...more });
  const ep = (s: Show, guid: string, more: Partial<Episode> = {}): Episode => ({ id: `${s.key}\u0001${guid}`, showKey: s.key, guid, title: `My ${guid}`, description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/a.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, ...more });
  const library = (...shows: LocalShow[]) => () => localFinder(shows);
  function setup(over: Partial<NostrHomeDeps> = {}) {
    const reader = new FakeReader((filters) => {
      if (filters[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, ME)];
      if (filters[0]!.kinds!.includes(0)) return [finalizeEvent({ kind: 0, created_at: NOW - 60, tags: [], content: JSON.stringify({ name: 'Friend', picture: 'https://pics.example.com/f.jpg' }) }, friend)];
      const all = [note(friend, SHOW_A, 'ep-1', NOW - 30), note(people[1]!, SHOW_B, 'ep-2', NOW - 60), note(people[1]!, SHOW_B, 'unknown', NOW - 90)];
      return filters[0]!.authors ? all.filter((e) => filters[0]!.authors!.includes(e.pubkey)) : all;
    });
    const resolve = vi.fn(async (guid: string, item: string) => (item === 'unknown' ? null : resolved(guid, item)));
    let me: string | null = MY_KEY, on = true, index = true;
    const saidNo = new Set<string>();
    const deps: NostrHomeDeps = {
      reader, readRelays: () => ['wss://read', 'wss://relay.fountain.fm'], accountRelays: () => ['wss://mine'], pubkey: () => me, commentsOn: () => on, ready: () => true,
      local: library(), canResolve: () => index, resolve, publisherOff: (url) => saidNo.has(url), now: () => NOW * 1000, ...over,
    };
    return { home: new NostrHome(deps), reader, resolve, signOut: () => { me = null; }, signInAs: (key: string) => { me = key; }, off: () => { on = false; }, noIndex: () => { index = false; }, saidNo };
  }

  it('On Nostr now: episodes Podcast Index can name, newest first, with their counts; the others as their notes', async () => {
    const { home } = setup();
    await home.refresh();
    expect(home.shownEveryone.map((e) => [e.from, e.title, e.showTitle, e.count, e.feedUrl])).toEqual([
      ['index', 'Episode ep-1', 'Show aaaa', 1, 'https://feeds.example.com/aaaa'],
      ['index', 'Episode ep-2', 'Show bbbb', 1, 'https://feeds.example.com/bbbb'],
      ['note', '', 'Show bbbb', 1, 'https://feeds.example.com/bbbb'], // its show, as ep-2's lookup matched it: Open the show
    ]);
    expect(home.shownEveryone.length).toBeLessThanOrEqual(ROW_SIZE);
  });

  it('named from the library first: no Podcast Index question for what it has', async () => {
    const mine = show(SHOW_A.toUpperCase());
    const { home, resolve } = setup({ local: library({ show: mine, guid: mine.podcastGuid, episodes: [ep(mine, 'ep-1')] }) });
    await home.refresh();
    const [first] = home.shownEveryone;
    expect([first!.from, first!.title, first!.showTitle, first!.feedUrl]).toEqual(['local', 'My ep-1', 'Mine AAAA', mine.key]);
    expect(resolve.mock.calls.map((c) => c[1])).not.toContain('ep-1');
    expect(home.shownFriends[0]!.from).toBe('local');
  });

  it('a UUID episode guid in another case, and a directory show with no podcast:guid of its own (by its listed guid), are named too', async () => {
    const UUID_ITEM = 'cccccccc-3333-4333-8333-333333333333';
    const reader = new FakeReader((f) => (f[0]!.kinds!.includes(1) && !f[0]!.authors ? [note(people[1]!, SHOW_A, UUID_ITEM, NOW - 30), note(people[2]!, SHOW_B, 'ep-5', NOW - 40)] : []));
    const a = show(SHOW_A), b = show(undefined, 'https://listed.example.com/feed');
    const { home } = setup({ reader, pubkey: () => null, canResolve: () => false, local: library({ show: a, guid: SHOW_A, episodes: [ep(a, UUID_ITEM.toUpperCase())] }, { show: b, guid: SHOW_B, episodes: [ep(b, 'ep-5')] }) });
    await home.refresh();
    expect(home.shownEveryone.map((e) => [e.from, e.title])).toEqual([['local', `My ${UUID_ITEM.toUpperCase()}`], ['local', 'My ep-5']]);
  });

  it('no Podcast Index key: both rows still shown, named from the library or as notes, and Podcast Index is never asked', async () => {
    const mine = show(SHOW_A), b = show(SHOW_B);
    const { home, resolve } = setup({ canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }, { show: b, guid: SHOW_B, episodes: [] }) });
    await home.refresh();
    expect(resolve).not.toHaveBeenCalled();
    expect(home.shownEveryone.map((e) => [e.from, e.itemGuid])).toEqual([['local', 'ep-1'], ['note', 'ep-2'], ['note', 'unknown']]);
    const unnamed = home.shownEveryone[1]!;
    // Who wrote it, what, and when: the note's own words, never a title made from them.
    expect([unnamed.title, unnamed.note!.text, unnamed.note!.at, unnamed.note!.who.pubkey]).toEqual(['', 'Great episode https://example.com <b>x</b>', NOW - 60, getPublicKey(people[1]!)]);
    expect(home.shownFriends.map((e) => [e.from, e.people[0]!.author.name])).toEqual([['local', 'Friend']]);
  });

  it('a note on a show the library has but not the episode: shown as the note, with the show to open', async () => {
    const mine = show(SHOW_B);
    const { home } = setup({ canResolve: () => false, local: library({ show: mine, guid: SHOW_B, episodes: [] }) });
    await home.refresh();
    const e = home.shownEveryone.find((x) => x.itemGuid === 'ep-2')!;
    expect([e.from, e.title, e.feedUrl, e.showTitle]).toEqual(['note', '', mine.key, 'Mine bbbb']);
  });

  it('the names of the people whose notes are shown as notes are asked for (and only theirs, for On Nostr now)', async () => {
    const reader = new FakeReader((f) => {
      if (f[0]!.kinds!.includes(0)) return [finalizeEvent({ kind: 0, created_at: NOW - 60, tags: [], content: JSON.stringify({ name: 'Someone <i>nice</i>' }) }, people[1]!)];
      return f[0]!.authors ? [] : [note(people[0]!, SHOW_A, 'ep-1', NOW - 30), note(people[1]!, SHOW_B, 'ep-2', NOW - 60)];
    });
    const mine = show(SHOW_A);
    const b = show(SHOW_B);
    const { home } = setup({ reader, pubkey: () => null, canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }, { show: b, guid: SHOW_B, episodes: [] }) });
    await home.refresh();
    const profiles = reader.asked.filter((q) => q.filters[0]!.kinds!.includes(0));
    expect(profiles.map((q) => [q.filters[0]!.authors, q.relays])).toEqual([[[getPublicKey(people[1]!)], ['wss://read', 'wss://relay.fountain.fm']]]);
    expect(home.shownEveryone[1]!.note!.who.author.name).toBe('Someone <i>nice</i>'); // plain text: shown as written
  });

  it('a note with no words, about an episode no one can name: left out', async () => {
    const quiet = finalizeEvent({ kind: 1, created_at: NOW - 30, tags: [['k', 'podcast:item:guid'], ['i', 'podcast:item:guid:ep-3'], ['i', `podcast:guid:${SHOW_A}`]], content: ' \u200b ' }, people[1]!);
    const { home } = setup({ reader: new FakeReader((f) => (f[0]!.authors ? [] : [quiet])), pubkey: () => null, canResolve: () => false });
    await home.refresh();
    expect(home.shownEveryone).toEqual([]);
  });

  it('a publisher’s no is honoured however it is named: the library’s episode or show, Podcast Index’s show, or a note on a show the library has', async () => {
    const a = show(SHOW_A), b = show(SHOW_B);
    const offEpisode = setup({ canResolve: () => false, local: library({ show: a, guid: SHOW_A, episodes: [ep(a, 'ep-1', { commentsOff: true })] }) });
    await offEpisode.home.refresh();
    expect(offEpisode.home.shownEveryone.map((e) => e.itemGuid)).not.toContain('ep-1');
    expect(offEpisode.home.shownFriends).toEqual([]);
    const offShow = setup({ canResolve: () => false, publisherOff: (key) => key === b.key, local: library({ show: b, guid: SHOW_B, episodes: [] }) });
    await offShow.home.refresh();
    expect(offShow.home.shownEveryone).toEqual([]); // ep-2 and the unnamed one are on show B; ep-1's show A is unchecked
    expect(offShow.home.shownFriends.map((e) => e.itemGuid)).toEqual(['ep-1']); // the friends row shows an unchecked one
    const offIndex = setup({ publisherOff: (url) => url === 'https://feeds.example.com/aaaa' });
    await offIndex.home.refresh();
    expect(offIndex.home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-2', 'unknown']);
    // And as it is shown: a no that comes later hides the note on that show at once.
    const later = setup({ canResolve: () => false, local: library({ show: a, guid: SHOW_A, episodes: [] }, { show: b, guid: SHOW_B, episodes: [] }) });
    await later.home.refresh();
    expect(later.home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1', 'ep-2', 'unknown']);
    later.saidNo.add(b.key);
    expect(later.home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1']);
    later.saidNo.add(a.key); // in the friends row too
    expect(later.home.shownFriends).toEqual([]);
  });

  it('a show whose publisher said no is left out, and so is a note on it no one could name', async () => {
    const { home } = setup({ publisherOff: (url) => url.endsWith('/bbbb') });
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1']);
  });

  it('From people you follow: who and what, asking your key only for the follow list, of your relays only', async () => {
    const { home, reader } = setup();
    await home.refresh();
    expect(home.shownFriends.map((e) => [e.people[0]!.author.name, e.people[0]!.author.picture, e.title])).toEqual([['Friend', 'https://pics.example.com/f.jpg', 'Episode ep-1']]);
    const withMyKey = reader.asked.filter((q) => JSON.stringify(q.filters).includes(MY_KEY));
    expect(withMyKey).toHaveLength(1);
    expect(withMyKey[0]!.filters[0]!.kinds).toEqual([3]);
    expect(withMyKey[0]!.relays).toEqual(['wss://mine']);
    const byFollows = reader.asked.find((q) => q.filters[0]!.authors?.includes(FRIEND) && q.filters[0]!.kinds!.includes(1))!;
    expect(byFollows.filters[0]!.authors).toEqual([FRIEND]);
  });

  it('everything about who you follow goes to your configured relays only, never Fountain’s; On Nostr now reads Fountain’s too', async () => {
    const { home, reader } = setup();
    await home.refresh();
    // (Names for On Nostr now's notes are asked of its own relays: of the people who wrote them.)
    const followQuestions = reader.asked.filter((q) => q.filters.some((f) => f.authors?.includes(FRIEND) || f.authors?.includes(MY_KEY)));
    expect(followQuestions.map((q) => q.filters[0]!.kinds)).toEqual([[3], [1, 1111], [0]]);
    for (const q of followQuestions) expect(q.relays).toEqual(['wss://mine']);
    const everyone = reader.asked.find((q) => !q.filters[0]!.authors)!;
    expect(everyone.relays).toEqual(['wss://read', 'wss://relay.fountain.fm']);
  });

  it('shown rows are checked as they are shown: a publisher’s no since; Podcast Index switched off asks it nothing more', async () => {
    const { home, noIndex, saidNo, resolve } = setup();
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1', 'ep-2', 'unknown']);
    saidNo.add('https://feeds.example.com/bbbb');
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1']); // 'unknown' is on show B too
    noIndex();
    const asked = resolve.mock.calls.length;
    await home.refresh(true);
    expect(resolve).toHaveBeenCalledTimes(asked);
    // Show B's publisher said no: its notes stay out, named or not (its guid was named as that feed before).
    expect(home.shownEveryone.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'note']]);
  });

  it('signed out: no friends row, and the follow list is never asked for (with or without Podcast Index)', async () => {
    const a = show(SHOW_A);
    const { home: noKey, reader: r0, signOut: out0 } = setup({ canResolve: () => false, local: library({ show: a, guid: SHOW_A, episodes: [] }) });
    await noKey.refresh();
    expect(noKey.shownFriends.map((e) => e.itemGuid)).toEqual(['ep-1']); // signed in: shown, no key needed
    out0();
    expect(noKey.shownFriends).toEqual([]);
    const asked = r0.asked.filter((q) => q.filters[0]!.kinds!.includes(3)).length;
    await noKey.refresh(true);
    expect(r0.asked.filter((q) => q.filters[0]!.kinds!.includes(3))).toHaveLength(asked);
    expect(noKey.shownEveryone.length).toBeGreaterThan(0);
    const { home, reader, signOut } = setup();
    await home.refresh();
    expect(home.shownFriends).toHaveLength(1);
    signOut();
    expect(home.shownFriends).toEqual([]); // at once
    await home.refresh(true);
    expect(home.friends).toEqual([]);
    const { home: fresh, reader: r2 } = setup({ pubkey: () => null });
    await fresh.refresh();
    expect(r2.asked.some((q) => q.filters[0]!.kinds!.includes(3))).toBe(false);
    expect(reader.asked.length).toBeGreaterThan(0);
  });

  it('before the config and the library are known: nothing asked, and asked as soon as they are', async () => {
    let ready = false;
    const { home, reader } = setup({ ready: () => ready });
    await home.refresh();
    expect(reader.asked).toHaveLength(0);
    ready = true;
    await home.refresh();
    expect(home.shownFriends).toHaveLength(1);
    expect(home.shownEveryone.length).toBeGreaterThan(0);
  });

  it('no configured relays known yet: no friends row (never another relay for the follow list)', async () => {
    const { home, reader } = setup({ accountRelays: () => [] });
    await home.refresh();
    expect(home.shownFriends).toEqual([]);
    expect(reader.asked.some((q) => q.filters[0]!.kinds!.includes(3))).toBe(false);
  });

  it('comments switched off: nothing asked, nothing shown, with or without Podcast Index', async () => {
    const { home, reader, off } = setup();
    await home.refresh();
    off();
    expect(home.shownEveryone).toEqual([]);
    expect(home.shownFriends).toEqual([]);
    const asked = reader.asked.length;
    await home.refresh(true);
    expect(reader.asked).toHaveLength(asked);
    for (const index of [true, false]) {
      const { home: offAtStart, reader: r2, resolve } = setup({ canResolve: () => index, commentsOn: () => false });
      await offAtStart.refresh();
      expect(r2.asked).toHaveLength(0);
      expect(resolve).not.toHaveBeenCalled();
      expect(offAtStart.shownEveryone).toEqual([]);
    }
  });

  /** A reader whose answers wait until let go (in order). */
  function held(answer: (filters: Filter[]) => Event[]) {
    const waiting: (() => void)[] = [];
    const asked: Filter[][] = [];
    const reader: RelayReader = {
      query: (_relays, filters, { signal }) => new Promise((resolve, reject) => {
        asked.push(filters);
        signal?.addEventListener('abort', () => reject(new Error('Called off')), { once: true });
        waiting.push(() => resolve({ events: answer(filters), complete: true }));
      }),
    };
    const letGo = async () => { while (waiting.length) waiting.shift()!(); await new Promise((r) => setTimeout(r, 20)); };
    return { reader, asked, letGo };
  }
  const followsOf = (key: Uint8Array) => () => [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, key)];

  it('comments switched off while it is asking: it is called off, and nothing more is asked', async () => {
    const h = held((f) => (f[0]!.kinds!.includes(3) ? followsOf(ME)() : [note(friend, SHOW_A, 'ep-1', NOW - 30)]));
    const { home, off, resolve } = setup({ reader: h.reader });
    const running = home.refresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.asked.map((f) => f[0]!.kinds)).toEqual([[1, 1111], [3]]);
    off();
    await home.refresh(); // as Home does when the switch changes
    await h.letGo();
    await running;
    expect(h.asked).toHaveLength(2); // no follows' notes, no profiles
    expect(resolve).not.toHaveBeenCalled();
    expect(home.loading).toBe(false);
  });

  it('another account while it is asking: the first is called off, the new one’s asked for', async () => {
    const other = generateSecretKey(), OTHER = getPublicKey(other);
    const h = held((f) => (f[0]!.kinds!.includes(3) ? (f[0]!.authors![0] === OTHER ? followsOf(other)() : followsOf(ME)()) : []));
    const { home, signInAs } = setup({ reader: h.reader });
    void home.refresh();
    await new Promise((r) => setTimeout(r, 0));
    signInAs(OTHER);
    void home.refresh();
    await new Promise((r) => setTimeout(r, 0));
    const lists = h.asked.filter((f) => f[0]!.kinds!.includes(3)).map((f) => f[0]!.authors![0]);
    expect(lists).toEqual([MY_KEY, OTHER]);
  });

  it('A, then B (still asking), then A again: A’s row is asked for again, not taken as fresh', async () => {
    const other = generateSecretKey(), OTHER = getPublicKey(other);
    const h = held((f) => (f[0]!.kinds!.includes(3) ? (f[0]!.authors![0] === OTHER ? followsOf(other)() : followsOf(ME)()) : []));
    const { home, signInAs } = setup({ reader: h.reader });
    const first = home.refresh();
    for (let i = 0; i < 5; i++) await h.letGo();
    await first;
    expect(home.friendsOf).toBe(MY_KEY);
    signInAs(OTHER);
    void home.refresh();
    await new Promise((r) => setTimeout(r, 0));
    signInAs(MY_KEY);
    void home.refresh();
    await new Promise((r) => setTimeout(r, 0));
    const lists = h.asked.filter((f) => f[0]!.kinds!.includes(3)).map((f) => f[0]!.authors![0]);
    expect(lists).toEqual([MY_KEY, OTHER, MY_KEY]);
  });

  it('signed out after a refresh whose public row failed: On Nostr now is asked for again', async () => {
    let publicFails = true;
    const answer = (filters: Filter[]) => {
      if (filters[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, ME)];
      if (filters[0]!.kinds!.includes(0)) return [];
      return filters[0]!.authors ? [note(friend, SHOW_A, 'ep-1', NOW - 30)] : [note(people[1]!, SHOW_B, 'ep-2', NOW - 60)];
    };
    const reader: RelayReader = {
      query: async (_relays, filters) => {
        if (publicFails && !filters[0]!.authors) throw new Error('No relay answered');
        return { events: answer(filters), complete: true };
      },
    };
    const { home, signOut } = setup({ reader });
    await home.refresh();
    expect(home.shownEveryone).toEqual([]);
    expect(home.shownFriends.map((e) => e.itemGuid)).toEqual(['ep-1']);
    publicFails = false; // the relay is back
    signOut();
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-2']);
  });

  it('the deadline during a slow Podcast Index lookup keeps what was found (the library’s, the notes), and isn’t taken as fresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mine = show(SHOW_A);
      const slow = (_g: string, _i: string, signal: AbortSignal) => new Promise<GuidEpisode | null>((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));
      const { home, reader } = setup({ pubkey: () => null, resolve: slow, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }) });
      const running = home.refresh();
      await vi.advanceTimersByTimeAsync(NOSTR_HOME_DEADLINE_MS + 10);
      await running;
      // ep-2 and 'unknown' are on show B, which nothing matched to a feed (Podcast Index was cut off): not shown to strangers.
      expect(home.shownEveryone.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'local']]);
      expect(home.loading).toBe(false);
      const asked = reader.asked.length;
      const again = home.refresh(); // at once: asked again, not fresh
      expect(reader.asked.length).toBeGreaterThan(asked);
      await vi.advanceTimersByTimeAsync(NOSTR_HOME_DEADLINE_MS + 10);
      await again;
    } finally {
      vi.useRealTimers();
    }
  });

  it('no title given names nothing: the library’s or Podcast Index’s placeholder (flagged) is shown as the note', async () => {
    expect([realTitle({ title: 'Untitled episode', untitled: true }), realTitle(undefined), realTitle({ title: ' Real ' })]).toEqual(['', '', 'Real']);
    const mine = show(SHOW_A);
    const untitled = (guid: string, item: string): GuidEpisode => ({ ...resolved(guid, item), episode: { guid: item, title: 'Untitled episode', untitled: true } });
    const { home } = setup({ pubkey: () => null, resolve: vi.fn(async (g: string, i: string) => (i === 'ep-2' ? untitled(g, i) : null)), local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1', { title: 'Untitled episode', untitled: true })] }) });
    await home.refresh();
    expect(home.shownEveryone.map((e) => [e.itemGuid, e.from, e.title, e.feedUrl, !!e.listed, !!e.saved])).toEqual([
      ['ep-1', 'note', '', mine.key, false, false], // the library's show: open it, kept as it was
      ['ep-2', 'note', '', 'https://feeds.example.com/bbbb', true, false], // Podcast Index's show: a public one
      // No one named it, but its show guid was matched (by ep-2's lookup): that show, to open.
      ['unknown', 'note', '', 'https://feeds.example.com/bbbb', true, false],
    ]);
  });

  it('an episode its publisher really called “Untitled episode” keeps its title (parsed now: untitled false, said outright)', async () => {
    const mine = show(SHOW_A);
    const { home } = setup({ pubkey: () => null, canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1', { title: 'Untitled episode', untitled: false })] }) });
    await home.refresh();
    expect([home.shownEveryone[0]!.from, home.shownEveryone[0]!.title]).toEqual(['local', 'Untitled episode']);
    expect(realTitle({ title: 'Untitled episode', untitled: false })).toBe('Untitled episode');
  });

  it('an episode saved before the flag (no `untitled` at all) with exactly our placeholder: no title, shown as the note', async () => {
    expect([realTitle({ title: 'Untitled episode' }), realTitle({ title: 'Untitled episode 2' }), realTitle({ title: 'untitled episode' })]).toEqual(['', 'Untitled episode 2', 'untitled episode']);
    const mine = show(SHOW_A);
    const { home } = setup({ pubkey: () => null, canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1', { title: 'Untitled episode' })] }) });
    await home.refresh();
    expect([home.shownEveryone[0]!.from, home.shownEveryone[0]!.title, home.shownEveryone[0]!.feedUrl]).toEqual(['note', '', mine.key]);
  });

  it('the feed parser and Podcast Index flag a missing title; a given one, even “Untitled episode”, is not flagged', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const rss = `<rss version="2.0"><channel><title>S</title><item><guid>a</guid><enclosure url="https://example.com/a.mp3" type="audio/mpeg" length="1"/></item><item><title>Untitled episode</title><guid>b</guid><enclosure url="https://example.com/b.mp3" type="audio/mpeg" length="1"/></item><item><title>Real</title><guid>c</guid><enclosure url="https://example.com/c.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
    const { episodes } = parseFeed(rss, 'https://feeds.example.com/s');
    // A real title in the placeholder's words says so outright (false), so it is never read as an old record.
    expect(episodes.map((e) => [e.guid, e.title, e.untitled])).toEqual([['a', 'Untitled episode', true], ['b', 'Untitled episode', false], ['c', 'Real', undefined]]);
    expect(episodes.map((e) => realTitle(e))).toEqual(['', 'Untitled episode', 'Real']);
  });

  it('the feed parser reports every episode’s no, past the episodes it keeps (MAX_EPISODES)', async () => {
    const { parseFeed, MAX_EPISODES } = await import('../src/lib/feed/parse.ts');
    const items = Array.from({ length: MAX_EPISODES + 1 }, (_, i) => `<item><title>E${i}</title><guid>g-${i}</guid>${i === MAX_EPISODES ? '<podcast:socialInteract protocol="disabled"/>' : ''}<enclosure url="https://example.com/${i}.mp3" type="audio/mpeg" length="1"/></item>`).join('');
    const parsed = parseFeed(`<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>S</title>${items}</channel></rss>`, 'https://feeds.example.com/long');
    expect(parsed.episodes).toHaveLength(MAX_EPISODES);
    expect(parsed.episodes.some((e) => e.guid === `g-${MAX_EPISODES}`)).toBe(false);
    expect(parsed.deniedItems).toEqual([`g-${MAX_EPISODES}`]);
  });

  it('every explicit no is read from the feed (namespace-correct): repeats, no enclosure, a guid-less item past 300, live items', async () => {
    const { parseFeed, MAX_EPISODES } = await import('../src/lib/feed/parse.ts');
    const off = '<podcast:socialInteract protocol="disabled"/>';
    const enc = (n: string) => `<enclosure url="https://example.com/${n}.mp3" type="audio/mpeg" length="1"/>`;
    const filler = Array.from({ length: MAX_EPISODES }, (_, i) => `<item><guid>f-${i}</guid>${enc(`f${i}`)}</item>`).join('');
    const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:other="https://example.com/not-podcast"><channel><title>S</title>
      <other:socialInteract protocol="disabled"/>
      <item><guid>dup</guid>${enc('a')}</item><item><guid>dup</guid>${off}${enc('b')}</item>
      <item><guid>no-enclosure</guid>${off}</item>
      <item><guid><![CDATA[c&d]]></guid><pi:socialInteract xmlns:pi="https://podcastindex.org/namespace/1.0" protocol="disabled"/>${enc('c')}</item>
      <item><guid>foreign</guid><other:socialInteract protocol="disabled"/>${enc('o')}</item>
      <item><guid>spaced</guid>${off}${enc('s')}</item >
      <item><guid>notes</guid><description><![CDATA[Turn off: ${off}]]></description><!-- ${off} -->${enc('n')}</item>
      <podcast:liveItem status="live"><guid>live</guid>${off}</podcast:liveItem>
      ${filler}
      <item>${off}${enc('x')}</item>
    </channel></rss>`;
    const parsed = parseFeed(rss, 'https://feeds.example.com/s');
    // The guid-less item comes 301st+ and isn't kept, but its no counts by the id it gets (its enclosure).
    expect(parsed.episodes.some((e) => e.guid === 'https://example.com/x.mp3')).toBe(false);
    expect(parsed.deniedItems).toEqual(['dup', 'no-enclosure', 'c&d', 'spaced', 'live', 'https://example.com/x.mp3']); // document order
    expect(parsed.show.commentsOff).toBeUndefined(); // the foreign namespace's, an item's or a live item's no is not the show's
    // The repeat kept is the first, without its own no: it takes the merged no (Details doesn't ask for comments).
    expect(parsed.episodes.find((e) => e.guid === 'dup')!.commentsOff).toBe(true);
    expect(parsed.oversized).toBeUndefined();
  });

  /**
   * Each replay twice: a bare "&" (escaped first, so read as XML), and "&nbsp;" (an entity XML
   * doesn't know: still not well-formed, so read leniently, as HTML: recovered).
   */
  const BROKEN = [['a bare “&”, read as XML', 'Arts & Culture', 'application/xml'], ['an unknown entity, recovered as HTML', 'Arts&nbsp;Culture', 'text/html']] as const;

  it.each(BROKEN)('%s: an episode’s no after its self-closed enclosure, and the show’s, are still read', async (_, title, how) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const { parseXml } = await import('../src/lib/feed/xml.ts');
    const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title><item><title>One</title><guid>ep-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/><podcast:socialInteract protocol="disabled"/></item></channel></rss>`;
    expect(rss.length).toBeLessThan(400);
    expect(parseXml(rss).contentType).toBe(how);
    const parsed = parseFeed(rss, 'https://feeds.example.com/arts');
    expect(parsed.deniedItems).toEqual(['ep-1']);
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([['ep-1', true]]);
    expect(parsed.show.commentsOff).toBeUndefined(); // the item's, not the show's
    const showWide = rss.replace('</item></channel>', '</item><podcast:socialInteract protocol="disabled"/></channel>').replace('<podcast:socialInteract protocol="disabled"/></item>', '</item>');
    expect(parseFeed(showWide, 'https://feeds.example.com/arts').show.commentsOff).toBe(true);
  });

  it.each(BROKEN)('%s: a guid after the self-closed enclosure (nested in it, recovered) is still the item’s id, and its no is that guid’s', async (_, title) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title><item><title>One</title><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/><guid>ep-1</guid><podcast:socialInteract protocol="disabled"/></item></channel></rss>`;
    const parsed = parseFeed(rss, 'https://feeds.example.com/arts');
    expect(parsed.deniedItems).toEqual(['ep-1']); // not the audio address
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([['ep-1', true]]);
    // Home keeps it for the guid notes name the episode by.
    const { home } = setup();
    home.learnFeed('https://feeds.example.com/arts', SHOW_A, false, parsed.deniedItems!);
    expect(home.denies('https://feeds.example.com/arts', SHOW_A, 'ep-1')).toBe('episode');
  });

  it.each(BROKEN)('%s: socialInteract under another prefix bound to the podcast namespace (pc:): the item’s no, a live item’s, and the show’s are all read', async (_, title) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const rss = `<rss version="2.0" xmlns:pc="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title><item><title>One</title><guid>ep-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/><pc:socialInteract protocol="disabled"/></item><pc:liveItem status="ended"><guid>live-1</guid><pc:socialInteract protocol="disabled"/></pc:liveItem></channel></rss>`;
    const parsed = parseFeed(rss, 'https://feeds.example.com/arts');
    expect(parsed.deniedItems).toEqual(['ep-1', 'live-1']);
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([['ep-1', true]]);
    expect(parsed.show.commentsOff).toBeUndefined();
    const showWide = rss.replace('</pc:liveItem></channel>', '</pc:liveItem><pc:socialInteract protocol="disabled"/></channel>');
    expect(parseFeed(showWide, 'https://feeds.example.com/arts').show.commentsOff).toBe(true);
  });

  it.each(BROKEN)('%s: a CDATA guid (GPT’s replay): the no is that guid’s, and an episode queued before it asks nothing', async (_, title) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title><podcast:guid>${SHOW_A}</podcast:guid><item><title>Forty-two</title><enclosure url="https://example.com/42.mp3" type="audio/mpeg" length="1"/><guid><![CDATA[arts-42]]></guid><podcast:socialInteract protocol="disabled"/></item></channel></rss>`;
    const parsed = parseFeed(rss, 'https://feeds.example.com/arts');
    expect(parsed.deniedItems).toEqual(['arts-42']); // not the audio address
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([['arts-42', true]]);
    // Home keeps it (the note on arts-42 goes), and so the one gate for any copy (comments.deniedElsewhere).
    const { home } = setup();
    home.learnFeed('https://feeds.example.com/arts', parsed.show.podcastGuid, false, parsed.deniedItems!);
    expect(home.denies('https://feeds.example.com/arts', undefined, 'arts-42')).toBe('episode');
    expect(home.denies('', SHOW_A, 'arts-42')).toBe('episode');
  });

  it.each(BROKEN)('%s: a show guid after a self-closed itunes:image (GPT’s replay), plain or CDATA: the show’s no reaches the notes named by that guid', async (_, title) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    for (const guid of [SHOW_B, `<![CDATA[${SHOW_B}]]>`]) {
      const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>${title}</title><itunes:image href="https://example.com/i.jpg"/><podcast:guid>${guid}</podcast:guid><podcast:socialInteract protocol="disabled"/><item><title>One</title><guid>ep-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/><podcast:guid>${SHOW_A}</podcast:guid></item></channel></rss>`;
      const parsed = parseFeed(rss, 'https://feeds.example.com/images');
      expect(parsed.show.podcastGuid).toBe(SHOW_B); // the channel's, never one in an item
      expect(parsed.show.commentsOff).toBe(true);
      const { home } = setup();
      home.learnFeed('https://feeds.example.com/images', parsed.show.podcastGuid, true, parsed.deniedItems!);
      expect(home.denies('', SHOW_B, 'ep-9')).toBe('show'); // a note named only by the show's guid
    }
  });

  it('“Arts & Culture” with pc: never declared (GPT’s replay): read as XML with pc bound to urn:undeclared:pc, its no’s still count, and Details asks nothing', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const { parseXml } = await import('../src/lib/feed/xml.ts');
    const { Comments } = await import('../src/lib/comments.svelte.ts');
    const rss = `<rss version="2.0"><channel><title>Arts & Culture</title><pc:guid>${SHOW_A}</pc:guid><item><title>Forty-two</title><guid>arts-42</guid><enclosure url="https://example.com/42.mp3" type="audio/mpeg" length="1"/><pc:socialInteract protocol="disabled"/></item><pc:liveItem status="ended"><guid>live-1</guid><pc:socialInteract protocol="disabled"/></pc:liveItem></channel></rss>`;
    const doc = parseXml(rss);
    expect(doc.contentType).toBe('application/xml');
    expect(doc.getElementsByTagName('pc:socialInteract')[0]?.namespaceURI).toBe('urn:undeclared:pc');
    const parsed = parseFeed(rss, 'https://feeds.example.com/arts');
    expect(parsed.show.podcastGuid).toBe(SHOW_A);
    expect(parsed.deniedItems).toEqual(['arts-42', 'live-1']);
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([['arts-42', true]]);
    expect(parsed.show.commentsOff).toBeUndefined();
    // Details on it: the one gate says no, and no relay is asked.
    const query = vi.fn();
    const comments = new Comments({ storage: null, relays: () => ['wss://relay.example.com'], reader: { query } });
    comments.markListed('https://feeds.example.com/arts', 'podcastindex');
    comments.noteRead(parsed);
    expect(comments.open(parsed.episodes[0]!, parsed.show).state.status).toBe('publisher-off');
    expect(query).not.toHaveBeenCalled();
    // The show's own no under the undeclared prefix: the whole show's.
    const showWide = rss.replace('</pc:liveItem></channel>', '</pc:liveItem><pc:socialInteract protocol="disabled"/></channel>');
    expect(parseFeed(showWide, 'https://feeds.example.com/arts').show.commentsOff).toBe(true);
  });

  it('the ampersand escaper: valid entities, CDATA and comments are left alone; only bare ones are escaped', async () => {
    const { escapeBareAmpersands } = await import('../src/lib/feed/xml.ts');
    expect(escapeBareAmpersands('a & b &amp; &lt; &#38; &#x26; &nbsp; &x.y-z; <x t="R&B"/> <![CDATA[x & y]]> <!-- p & q --> &# &#x; &1; &')).toBe(
      'a &amp; b &amp; &lt; &#38; &#x26; &nbsp; &x.y-z; <x t="R&amp;B"/> <![CDATA[x & y]]> <!-- p & q --> &amp;# &amp;#x; &amp;1; &amp;');
    // An unclosed CDATA: the rest as it is (and the XML reader refuses it).
    expect(escapeBareAmpersands('a & <![CDATA[b & c')).toBe('a &amp; <![CDATA[b & c');
    expect(escapeBareAmpersands('well-formed &amp; unchanged')).toBe('well-formed &amp; unchanged');
    // XML's name grammar: "_", ":" or a letter of any script first; marks, digits, "-", ".", "·" after.
    expect(escapeBareAmpersands('&_share; &:x; &é; &日本; &a·b; &e\u0301t; &-x; &.x; &·x; &0x;')).toBe('&_share; &:x; &é; &日本; &a·b; &e\u0301t; &amp;-x; &amp;.x; &amp;·x; &amp;0x;');
    // Exactly XML 1.0's ranges: an Arabic-Indic digit (U+0662) is a NameChar; "×" (U+00D7) and "÷" (U+00F7) are in no range, nor is U+2000.
    expect(escapeBareAmpersands('&حصة٢; &x\u{10000}; &a×b; &a÷; &\u2000;')).toBe('&حصة٢; &x\u{10000}; &amp;a×b; &amp;a÷; &amp;\u2000;');
  });

  it('the ampersand escaper, left to right: a processing instruction is passed over whole (its “<!--” is no comment), so CDATA after it is kept exactly', async () => {
    const { escapeBareAmpersands, repairAmpersands } = await import('../src/lib/feed/xml.ts');
    const pi = '<?xml-stylesheet href="a?x=1&y=2"?>';
    expect(escapeBareAmpersands(`${pi}<t>R & D</t>`)).toBe(`${pi}<t>R &amp; D</t>`);
    // GPT's replay: "<!--" inside a processing instruction, "-->" inside CDATA after it.
    expect(escapeBareAmpersands('<?note keep <!-- out ?><t>Tom & Jerry</t><g><![CDATA[draft --> R&D]]></g> & <!-- a & b --> &')).toBe(
      '<?note keep <!-- out ?><t>Tom &amp; Jerry</t><g><![CDATA[draft --> R&D]]></g> &amp; <!-- a & b --> &amp;');
    // Each span ends at its own closer only: "?>" in a comment or CDATA closes nothing.
    expect(escapeBareAmpersands('<!-- ?> & --> & <![CDATA[ ?> --> & ]]> &')).toBe('<!-- ?> & --> &amp; <![CDATA[ ?> --> & ]]> &amp;');
    // One left open: the rest as it is, and said so; where "amp;" went, said too.
    for (const open of ['<?pi & ', '<!-- & ', '<![CDATA[ & ']) {
      expect(repairAmpersands(`a & ${open}b & c`)).toEqual({ text: `a &amp; ${open}b & c`, inserted: [3], complete: false });
    }
    expect(repairAmpersands('& x &')).toEqual({ text: '&amp; x &amp;', inserted: [1, 9], complete: true });
  });

  it('the ampersand escaper is linear: a megabyte of “&”, of “&a”, of unclosed CDATA, of comments before a far CDATA, of “<?” and “<!--” openers', async () => {
    const { escapeBareAmpersands } = await import('../src/lib/feed/xml.ts');
    for (const junk of ['&'.repeat(1_000_000), '&a'.repeat(500_000), '<![CDATA['.repeat(110_000), `${'<!--x-->'.repeat(125_000)}<![CDATA[&]]>`, `&${'a'.repeat(1_000_000)}`,
      '<?'.repeat(500_000), '<!--'.repeat(250_000), '<?<!--'.repeat(170_000), '<'.repeat(1_000_000), '<!-'.repeat(340_000), `${'<?x?>&'.repeat(170_000)}`, `${'<!---->&'.repeat(125_000)}`]) {
      const t = performance.now();
      escapeBareAmpersands(junk);
      expect(performance.now() - t).toBeLessThan(1000);
    }
  });

  it('a repeat or live item that says no, its UUID in another case: the kept episode says no too (Details asks nothing)', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const U = 'cccccccc-3333-4333-8333-333333333333', V = 'dddddddd-4444-4444-8444-444444444444';
    const off = '<podcast:socialInteract protocol="disabled"/>';
    const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>S</title>
      <item><guid>${U.toUpperCase()}</guid><enclosure url="https://example.com/u.mp3" type="audio/mpeg" length="1"/></item>
      <item><guid>${U}</guid>${off}</item>
      <item><guid>${V.toUpperCase()}</guid><enclosure url="https://example.com/v.mp3" type="audio/mpeg" length="1"/></item>
      <podcast:liveItem status="ended"><guid>${V}</guid>${off}</podcast:liveItem>
    </channel></rss>`;
    const parsed = parseFeed(rss, 'https://feeds.example.com/s');
    expect(parsed.episodes.map((e) => [e.guid, e.commentsOff])).toEqual([[U.toUpperCase(), true], [V.toUpperCase(), true]]);
  });

  it('a self-closing live item before the channel’s own no: the show’s no is still read', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const rss = `<rss version="2.0" xmlns:pc="https://podcastindex.org/namespace/1.0"><channel><title>S</title><pc:liveItem status="ended" /><pc:socialInteract protocol="disabled"/><item><guid>a</guid><enclosure url="https://example.com/a.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
    expect(parseFeed(rss, 'https://feeds.example.com/s').show.commentsOff).toBe(true);
  });

  it('a feed too big to read whole (past MAX_FEED_CHARS) is flagged oversized, not a no: the app’s own flag untouched', async () => {
    const { parseFeed, MAX_FEED_CHARS } = await import('../src/lib/feed/parse.ts');
    const pad = 'x'.repeat(20_000);
    const items = Array.from({ length: 260 }, (_, i) => `<item><title>E${i}</title><guid>big-${i}</guid><description>${pad}</description><enclosure url="https://example.com/${i}.mp3" type="audio/mpeg" length="1"/></item>`).join('');
    const rss = `<rss version="2.0"><channel><title>Big</title>${items}</channel></rss>`;
    expect(rss.length).toBeGreaterThan(MAX_FEED_CHARS);
    const parsed = parseFeed(rss, 'https://feeds.example.com/big');
    expect(parsed.oversized).toEqual({ channel: false }); // only episodes were cut: the show's own details were all read
    expect(parsed.show.commentsOff).toBeUndefined();
  });

  it('a cut says whether any of the show’s own details were dropped that could say no (channelCut)', async () => {
    const { cutFeed } = await import('../src/lib/feed/parse.ts');
    const item = (i: number) => `<item><guid>c-${i}</guid><description>${'x'.repeat(20_000)}</description><enclosure url="https://example.com/${i}.mp3" type="audio/mpeg" length="1"/></item>`;
    const items = (n: number) => Array.from({ length: n }, (_, i) => item(i)).join('');
    const feed = (body: string, tail = '') => `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>S</title>${body}${tail}</channel></rss>`;
    const no = '<podcast:socialInteract protocol="disabled"/>';
    expect(cutFeed(feed(items(80)), 1_000_000).channelCut).toBe(false); // episodes alone
    // An episode's own socialInteract, dropped with it: that episode's (not read), not the show's.
    expect(cutFeed(feed(items(60) + item(60).replace('</item>', `${no}</item>`)), 1_000_000).channelCut).toBe(false);
    // The show's own, between episodes that were dropped, or in a long tail that was dropped.
    expect(cutFeed(feed(items(60) + no + items(20)), 1_000_000).channelCut).toBe(true);
    expect(cutFeed(feed(items(45), `<description>${'y'.repeat(150_000)}</description>${no}`), 1_000_000).channelCut).toBe(true);
    // A short tail is kept, and read.
    const kept = cutFeed(feed(items(80), no), 1_000_000);
    expect(kept.channelCut).toBe(false);
    expect(kept.xml).toContain(no);
  });

  it('an unchecked feed (too big to read whole): left out of On Nostr now, still in From people you follow; a card shown stays, and opens', async () => {
    const unchecked = new Set<string>();
    const { home } = setup({ feedUnchecked: (url) => unchecked.has(url) });
    await home.refresh();
    const card = home.shownEveryone.find((e) => e.itemGuid === 'ep-1')!; // Podcast Index matched show A to feeds.example.com/aaaa
    expect(card.feedUrl).toBe('https://feeds.example.com/aaaa');
    unchecked.add('https://feeds.example.com/aaaa');
    // Already shown: not a no, so it neither goes nor closes.
    expect(home.shownEveryone.map((e) => e.itemGuid)).toContain('ep-1');
    expect(home.stillShown(card)).toBe(true);
    await home.refresh(true);
    expect(home.shownEveryone.map((e) => e.itemGuid)).not.toContain('ep-1');
    expect(home.shownFriends.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'index']]); // a large followed show stays
    // Read whole again: checked again, back in On Nostr now.
    unchecked.clear();
    await home.refresh(true);
    expect(home.shownEveryone.map((e) => e.itemGuid)).toContain('ep-1');
  });

  it('hostile feed text (a megabyte of unclosed socialInteract or guid tags) is dealt with quickly', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    for (const junk of ['<podcast:socialInteract ', '<guid ', '<socialInteract ']) {
      const rss = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>S</title><item><guid>a</guid>${junk.repeat(Math.ceil(1_000_000 / junk.length))}</item></channel></rss>`;
      const t = performance.now();
      try { parseFeed(rss, 'https://feeds.example.com/s'); } catch { /* refused is fine */ }
      expect(performance.now() - t).toBeLessThan(2000);
    }
  });

  it('On Nostr now without a key: a dozen and more episodes of shows it can’t check don’t crowd out an older one from the library', async () => {
    const strangers = Array.from({ length: 15 }, (_, i) => note(people[i % 4]!, SHOW_B, `b-${i}`, NOW - i));
    const ours = note(people[1]!, SHOW_A, 'ep-1', NOW - 900);
    const mine = show(SHOW_A);
    const { home } = setup({ pubkey: () => null, canResolve: () => false, reader: new FakeReader((f) => (f[0]!.kinds!.includes(0) ? [] : [...strangers, ours])), local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }) });
    await home.refresh();
    expect(home.shownEveryone.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'local']]);
    // With Podcast Index to name them, or in the friends row (which shows unchecked notes), every show is read.
    const resolve = vi.fn(async () => null);
    const withKey = setup({ pubkey: () => null, resolve, reader: new FakeReader((f) => (f[0]!.kinds!.includes(0) ? [] : [...strangers, ours])), local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }) });
    await withKey.home.refresh();
    expect(resolve).toHaveBeenCalledTimes(MAX_ACTIVITY); // every show read, the newest dozen kept: at most MAX_ACTIVITY questions
  });

  it('an episode its feed says no to (read since, as the library holds it now): left out, and stillShown says so', async () => {
    const offEp = new Set<string>();
    const { home } = setup({ pubkey: () => null, episodeOff: (feed, item) => offEp.has(`${feed} ${item}`) });
    await home.refresh();
    const card = home.shownEveryone.find((e) => e.itemGuid === 'ep-1')!;
    expect(home.stillShown(card)).toBe(true);
    offEp.add('https://feeds.example.com/aaaa ep-1');
    expect(home.shownEveryone.map((e) => e.itemGuid)).not.toContain('ep-1');
    expect(home.stillShown(card)).toBe(false);
  });

  it('a show guid newly matched to a feed whose publisher said no: an open note on it sees that at once (reactive)', async () => {
    let index = false;
    const { home } = setup({ canResolve: () => index, publisherOff: (url) => url === 'https://feeds.example.com/aaaa' });
    await home.refresh();
    const [friendNote] = home.shownFriends; // on show A, which no feed is known for yet
    expect(friendNote!.feedUrl).toBe('');
    const open = watch(() => home.stillShown(friendNote!, MY_KEY));
    expect(open.value).toBe(true);
    index = true;
    await home.refresh(true); // Podcast Index matches show A to its feed, which said no
    expect(open.value).toBe(false);
    open.stop();
  });

  it('an episode-level no learned for a show matched since a note was opened (its card had no feed): the open note sees it', async () => {
    let index = false;
    const { home } = setup({ canResolve: () => index, episodeOff: (feed, item) => feed === 'https://feeds.example.com/aaaa' && item === 'ep-1' });
    await home.refresh();
    const [friendNote] = home.shownFriends; // ep-1 on show A, which no feed is known for yet
    expect([friendNote!.itemGuid, friendNote!.feedUrl]).toEqual(['ep-1', '']);
    const open = watch(() => home.stillShown(friendNote!, MY_KEY));
    expect(open.value).toBe(true);
    index = true;
    await home.refresh(true); // show A matched to its feed, which says no to ep-1
    expect(open.value).toBe(false);
    expect(home.shownFriends.map((e) => e.itemGuid)).not.toContain('ep-1');
    open.stop();
  });

  it('a dozen episodes of a show known to have said no don’t fill the cap: the one that can be shown still is', async () => {
    const denied = Array.from({ length: MAX_ACTIVITY }, (_, i) => note(people[i % 4]!, SHOW_B, `b-${i}`, NOW - i));
    const ours = note(people[1]!, SHOW_A, 'ep-1', NOW - 900);
    const a = show(SHOW_A), b = show(SHOW_B);
    const local = library({ show: a, guid: SHOW_A, episodes: [ep(a, 'ep-1')] }, { show: b, guid: SHOW_B, episodes: [ep(b, 'b-0')] });
    const reader = () => new FakeReader((f) => (f[0]!.kinds!.includes(0) ? [] : [...denied, ours]));
    // No key (only shows the library knows are read) and with one (every show read).
    for (const index of [false, true]) {
      const resolve = vi.fn(async () => null);
      const s = setup({ pubkey: () => null, canResolve: () => index, resolve, reader: reader(), local });
      s.saidNo.add(b.key);
      await s.home.refresh();
      expect(s.home.shownEveryone.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'local']]);
      expect(resolve).not.toHaveBeenCalled(); // the denied show's episodes never got as far as a lookup
    }
  });

  it('a note in both rows opens the same show, whichever row’s lookup matched it and whichever row finished first', async () => {
    const both = note(friend, SHOW_B, 'unknown', NOW - 30); // by a friend: in both rows; no one can name it
    const named = note(people[1]!, SHOW_B, 'ep-2', NOW - 60); // On Nostr now only: its (slow) lookup matches show B
    const reader = new FakeReader((f) => {
      if (f[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, ME)];
      if (f[0]!.kinds!.includes(0)) return [];
      return f[0]!.authors ? [both].filter((e) => f[0]!.authors!.includes(e.pubkey)) : [both, named];
    });
    const resolve = vi.fn(async (guid: string, item: string) => {
      if (item !== 'ep-2') return null;
      await new Promise((r) => setTimeout(r, 30)); // after the friends row is done
      return resolved(guid, item);
    });
    const { home } = setup({ reader, resolve });
    await home.refresh();
    const inEveryone = home.shownEveryone.find((e) => e.itemGuid === 'unknown')!;
    const inFriends = home.shownFriends.find((e) => e.itemGuid === 'unknown')!;
    expect([inEveryone.feedUrl, inEveryone.showTitle, !!inEveryone.listed]).toEqual(['https://feeds.example.com/bbbb', 'Show bbbb', true]);
    expect([inFriends.feedUrl, inFriends.showTitle, !!inFriends.listed]).toEqual([inEveryone.feedUrl, inEveryone.showTitle, true]);
  });

  it('two library feeds with the same show and episode guids, the second saying no to the episode: both rows leave it out', async () => {
    const first = show(SHOW_A, 'https://one.example.com/feed'), second = show(SHOW_A, 'https://two.example.com/feed');
    const { home } = setup({
      canResolve: () => false,
      local: library({ show: first, guid: SHOW_A, episodes: [ep(first, 'ep-1')] }, { show: second, guid: SHOW_A, episodes: [ep(second, 'ep-1')] }),
      episodeOff: (feed, item) => feed === second.key && item === 'ep-1',
    });
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).not.toContain('ep-1');
    expect(home.shownFriends.map((e) => e.itemGuid)).not.toContain('ep-1');
  });

  it('an open follows note closes when the library comes to have its show, and that show’s publisher said no', async () => {
    let shows: LocalShow[] = [];
    const s = setup({ canResolve: () => false, local: () => localFinder(shows) });
    await s.home.refresh();
    const [friendNote] = s.home.shownFriends; // ep-1 on show A: no feed known
    expect([friendNote!.itemGuid, friendNote!.feedUrl]).toEqual(['ep-1', '']);
    const open = watch(() => s.home.stillShown(friendNote!, MY_KEY));
    expect(open.value).toBe(true);
    const mine = show(SHOW_A);
    shows = [{ show: mine, guid: SHOW_A, episodes: [] }];
    s.saidNo.add(mine.key);
    await s.home.refresh(true); // the denial is found before the cap: the match is remembered all the same
    expect(open.value).toBe(false);
    open.stop();
  });

  it('a note in On Nostr now that only the friends row’s (slower) lookup matches to a feed: kept, and shown with that show', async () => {
    const stranger = note(people[1]!, SHOW_B, 'unknown', NOW - 30); // On Nostr now only; no one can name it
    const named = note(friend, SHOW_B, 'ep-2', NOW - 60); // the friends row's: its slow lookup matches show B
    const reader = new FakeReader((f) => {
      if (f[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, ME)];
      if (f[0]!.kinds!.includes(0)) return [];
      return f[0]!.authors ? [named] : [stranger];
    });
    const resolve = vi.fn(async (guid: string, item: string) => {
      if (item !== 'ep-2') return null;
      await new Promise((r) => setTimeout(r, 30)); // after On Nostr now is done
      return resolved(guid, item);
    });
    const { home } = setup({ reader, resolve });
    await home.refresh();
    expect(home.shownEveryone.map((e) => [e.itemGuid, e.from, e.feedUrl, !!e.listed])).toEqual([['unknown', 'note', 'https://feeds.example.com/bbbb', true]]);
    expect(home.shownFriends.map((e) => [e.itemGuid, e.from])).toEqual([['ep-2', 'index']]);
  });

  it('six library feeds share a show guid, the second says no (to the show, or to the episode): both rows leave it out, however many feeds are kept', async () => {
    const feeds = Array.from({ length: 6 }, (_, i) => show(SHOW_A, `https://f${i}.example.com/feed`));
    const local = library(...feeds.map((f, i) => ({ show: f, guid: SHOW_A, episodes: i < 2 ? [ep(f, 'ep-1')] : [] })));
    for (const level of ['show', 'episode'] as const) {
      const s = setup({ canResolve: () => false, local, ...(level === 'episode' ? { episodeOff: (feed: string, item: string) => feed === feeds[1]!.key && item === 'ep-1' } : {}) });
      if (level === 'show') s.saidNo.add(feeds[1]!.key);
      await s.home.refresh();
      expect(s.home.shownEveryone.map((e) => e.itemGuid)).not.toContain('ep-1');
      expect(s.home.shownFriends.map((e) => e.itemGuid)).not.toContain('ep-1');
    }
  });

  it('five library feeds share a show guid, the first opted out: its dozen newer episodes don’t crowd out an older one that can be shown', async () => {
    const denied = Array.from({ length: MAX_ACTIVITY }, (_, i) => note(people[i % 4]!, SHOW_B, `b-${i}`, NOW - i));
    const ours = note(people[1]!, SHOW_A, 'ep-1', NOW - 900);
    const a = show(SHOW_A), bs = Array.from({ length: 5 }, (_, i) => show(SHOW_B, `https://b${i}.example.com/feed`));
    const local = library({ show: a, guid: SHOW_A, episodes: [ep(a, 'ep-1')] }, ...bs.map((b) => ({ show: b, guid: SHOW_B, episodes: [] })));
    for (const index of [false, true]) {
      const resolve = vi.fn(async () => null);
      const s = setup({ pubkey: () => null, canResolve: () => index, resolve, reader: new FakeReader((f) => (f[0]!.kinds!.includes(0) ? [] : [...denied, ours])), local });
      s.saidNo.add(bs[0]!.key);
      await s.home.refresh();
      expect(s.home.shownEveryone.map((e) => [e.itemGuid, e.from])).toEqual([['ep-1', 'local']]);
      expect(resolve).not.toHaveBeenCalled();
    }
  });

  it('an open note is checked against the library at every refresh, even when no relay sends it again', async () => {
    for (const level of ['show', 'episode'] as const) {
      let shows: LocalShow[] = [];
      let sendIt = true;
      const offEp = new Set<string>();
      const reader = new FakeReader((f) => {
        if (f[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND]], content: '' }, ME)];
        if (f[0]!.kinds!.includes(0)) return [];
        return sendIt ? [note(friend, SHOW_A, 'ep-1', NOW - 30)] : [];
      });
      const s = setup({ reader, canResolve: () => false, local: () => localFinder(shows), episodeOff: (feed, item) => offEp.has(`${feed} ${item}`) });
      await s.home.refresh();
      const [friendNote] = s.home.shownFriends; // ep-1 on show A: no feed known
      expect(friendNote!.feedUrl).toBe('');
      const release = s.home.holdOpen(friendNote!); // as its dialog does
      const open = watch(() => s.home.stillShown(friendNote!, MY_KEY));
      expect(open.value).toBe(true);
      const mine = show(SHOW_A);
      shows = [{ show: mine, guid: SHOW_A, episodes: [] }];
      if (level === 'show') s.saidNo.add(mine.key); else offEp.add(`${mine.key} ep-1`);
      sendIt = false; // the relays don't send that note this time
      await s.home.refresh(true);
      expect(open.value).toBe(false);
      open.stop();
      release();
    }
  });

  it('a no found on opening a card (deny): kept through later refreshes, for the episode or the whole show', async () => {
    const { home } = setup({ pubkey: () => null });
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1', 'ep-2', 'unknown']);
    home.deny(SHOW_A, 'ep-1');
    home.deny(SHOW_B.toUpperCase());
    await home.refresh(true);
    expect(home.shownEveryone).toEqual([]);
  });

  it('a feed read (learnFeed): the whole show’s no and each episode’s are kept, by its guid (a UUID only)', async () => {
    const { home } = setup({ pubkey: () => null });
    home.learnFeed('https://elsewhere.example.com/feed', 'not-a-uuid', true, ['ep-1']);
    home.deny('not-a-uuid');
    await home.refresh();
    expect(home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1', 'ep-2', 'unknown']);
    home.learnFeed('https://other-a.example.com/feed', SHOW_A, false, ['ep-1']);
    home.learnFeed('https://other-b.example.com/feed', SHOW_B.toUpperCase(), true, []);
    await home.refresh(true);
    expect(home.shownEveryone).toEqual([]);
  });

  it('a feed with no podcast:guid that Podcast Index matched a show guid to: its no’s, by its address, hide the cards (at once, and after)', async () => {
    const { home } = setup({ pubkey: () => null });
    await home.refresh();
    const shown = watch(() => home.shownEveryone.map((e) => e.itemGuid));
    expect(shown.value).toEqual(['ep-1', 'ep-2', 'unknown']);
    home.learnFeed('https://feeds.example.com/aaaa', undefined, false, ['ep-1']); // an episode's no
    expect(shown.value).toEqual(['ep-2', 'unknown']);
    home.learnFeed('https://feeds.example.com/bbbb', undefined, true, []); // the whole show's no
    expect(shown.value).toEqual([]);
    await home.refresh(true);
    expect(home.shownEveryone).toEqual([]);
    shown.stop();
  });

  it('an address that said no without a guid, then gives the guid without the episode: the earlier no goes to the guid (an open note closes)', async () => {
    const { home } = setup({ pubkey: () => null });
    await home.refresh();
    const card = home.shownEveryone.find((e) => e.itemGuid === 'ep-1')!; // on the public feed (Podcast Index's)
    const open = watch(() => home.stillShown(card));
    expect(open.value).toBe(true);
    const PRIVATE = 'https://private.example.com/feed';
    home.learnFeed(PRIVATE, undefined, false, ['ep-1']); // a private feed, no guid: matched to nothing yet
    expect(open.value).toBe(true);
    home.learnFeed(PRIVATE, SHOW_A, false, []); // now with show A's guid, and ep-1 gone from it
    expect(open.value).toBe(false);
    open.stop();
  });

  it('an address that gave the guid once, then says no on a read without it: the no still goes to that guid (an open note closes)', async () => {
    const { home } = setup({ pubkey: () => null });
    await home.refresh();
    const card = home.shownEveryone.find((e) => e.itemGuid === 'ep-1')!;
    const open = watch(() => home.stillShown(card));
    const PRIVATE = 'https://private.example.com/feed';
    home.learnFeed(PRIVATE, SHOW_A, false, []); // the private feed, with show A's guid, no no's yet
    expect(open.value).toBe(true);
    home.learnFeed(PRIVATE, undefined, false, ['ep-1']); // read again: no guid this time, and a no for ep-1
    expect(open.value).toBe(false);
    open.stop();
  });

  it('a feed’s no read before any show guid was matched to it: the guid takes it once matched', async () => {
    const { home } = setup({ pubkey: () => null });
    home.learnFeed('https://feeds.example.com/aaaa', undefined, false, ['ep-1']);
    home.learnFeed('https://feeds.example.com/bbbb', undefined, true, []);
    await home.refresh();
    expect(home.shownEveryone).toEqual([]);
  });

  it('profiles are asked for only for who a card shows: a newer link-only post’s writer and an older readable one’s, one lookup each way', async () => {
    const other = people[2]!;
    const linkOnly = finalizeEvent({ kind: 1, created_at: NOW - 10, tags: [['k', 'podcast:item:guid'], ['i', 'podcast:item:guid:ep-1'], ['i', `podcast:guid:${SHOW_A}`]], content: 'https://example.com/x' }, other);
    const readable = note(friend, SHOW_A, 'ep-1', NOW - 60);
    const profilesAsked = (r: FakeReader) => r.asked.filter((q) => q.filters.some((f) => f.kinds?.includes(0))).flatMap((q) => q.filters.flatMap((f) => f.authors ?? []));
    const reader = () => new FakeReader((f) => {
      if (f[0]!.kinds!.includes(3)) return [finalizeEvent({ kind: 3, created_at: NOW - 60, tags: [['p', FRIEND], ['p', getPublicKey(other)]], content: '' }, ME)];
      if (f[0]!.kinds!.includes(0)) return [];
      return f[0]!.authors ? [linkOnly, readable] : [];
    });
    // Named (the library has it): the card shows who wrote the newest.
    const mine = show(SHOW_A);
    const namedReader = reader();
    const named = setup({ reader: namedReader, canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [ep(mine, 'ep-1')] }) });
    await named.home.refresh();
    expect(named.home.shownFriends.map((e) => [e.from, e.people[0]!.pubkey])).toEqual([['local', getPublicKey(other)]]);
    expect(profilesAsked(namedReader)).toEqual([getPublicKey(other)]);
    // A note: the card shows the readable note's writer.
    const noteReader = reader();
    const asNote = setup({ reader: noteReader, canResolve: () => false });
    await asNote.home.refresh();
    expect(asNote.home.shownFriends.map((e) => [e.from, e.note!.who.pubkey])).toEqual([['note', FRIEND]]);
    expect(profilesAsked(noteReader)).toEqual([FRIEND]);
  });

  it('profiles are asked for only for the cards that will be shown: none for notes left out', async () => {
    const { home, reader } = setup({ pubkey: () => null, resolve: vi.fn(async () => null) }); // nothing named: every note unchecked
    await home.refresh();
    expect(home.shownEveryone).toEqual([]);
    expect(reader.asked.some((q) => q.filters.some((f) => f.kinds?.includes(0)))).toBe(false);
  });

  it('a card the library named carries the library’s own episode and show (OK opens those)', async () => {
    const mine = show(SHOW_A);
    const saved = ep(mine, 'ep-1', { title: 'Kept in Up next' });
    const { home } = setup({ pubkey: () => null, canResolve: () => false, local: library({ show: mine, guid: SHOW_A, episodes: [saved] }) });
    await home.refresh();
    expect(home.shownEveryone[0]!.saved).toEqual({ episode: saved, show: mine });
  });

  it('notes on a show no feed is known for: shown in From people you follow, left out of On Nostr now (a publisher’s no can’t be checked)', async () => {
    expect(SHOW_UNMAPPED_NOTES).toEqual({ friends: true, everyone: false });
    const { home } = setup({ canResolve: () => false }); // nothing in the library, no key: nothing can be checked
    await home.refresh();
    expect(home.shownEveryone).toEqual([]);
    expect(home.shownFriends.map((e) => [e.itemGuid, e.from, e.feedUrl])).toEqual([['ep-1', 'note', '']]);
    // Matched to a feed (here, the library has show B): On Nostr now shows the notes on it.
    const b = show(SHOW_B);
    const mapped = setup({ canResolve: () => false, local: library({ show: b, guid: SHOW_B, episodes: [] }) });
    await mapped.home.refresh();
    expect(mapped.home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-2', 'unknown']);
    // The switch, per row, the one place either is decided.
    const flipped = setup({ canResolve: () => false, unmappedNotes: { friends: false, everyone: true } });
    await flipped.home.refresh();
    expect(flipped.home.shownEveryone.map((e) => e.itemGuid)).toEqual(['ep-1', 'ep-2', 'unknown']);
    expect(flipped.home.shownFriends).toEqual([]);
  });

  it('stillShown, for an open note: comments on, no publisher’s no, and for the friends row the same account still signed in', async () => {
    const b = show(SHOW_B);
    const { home, off, saidNo, signOut, signInAs } = setup({ canResolve: () => false, local: library({ show: b, guid: SHOW_B, episodes: [] }) });
    await home.refresh();
    const [friendNote] = home.shownFriends;
    const onB = home.shownEveryone.find((e) => e.itemGuid === 'ep-2')!;
    expect([home.stillShown(friendNote!, MY_KEY), home.stillShown(onB)]).toEqual([true, true]);
    expect(home.stillShown(friendNote!, getPublicKey(people[3]!))).toBe(false); // opened for someone else
    saidNo.add(b.key);
    expect(home.stillShown(onB)).toBe(false);
    signInAs(getPublicKey(people[3]!));
    expect(home.stillShown(friendNote!, MY_KEY)).toBe(false);
    signOut();
    expect([home.stillShown(friendNote!, MY_KEY), home.stillShown(friendNote!, null)]).toEqual([false, false]);
    // As On Nostr now's: the friend's note is on show A, which no feed is known for: not for strangers.
    expect(home.stillShown(friendNote!)).toBe(false);
    off();
    expect(home.stillShown(friendNote!, MY_KEY)).toBe(false);
  });

  it('the deadline (or calling it off) stops Podcast Index lookups too', async () => {
    const signals: AbortSignal[] = [];
    const { home } = setup({ resolve: (_g, _i, signal) => { signals.push(signal); return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('Called off')))); }, pubkey: () => null });
    const running = home.refresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(signals.length).toBeGreaterThan(0);
    home.stop();
    await running;
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('asks again only after a few minutes', async () => {
    const { home, reader } = setup();
    await home.refresh();
    const asked = reader.asked.length;
    await home.refresh();
    expect(reader.asked).toHaveLength(asked);
  });
});

describe('Podcast Index by guid (the server)', () => {
  const feed = { id: 42, url: 'https://feeds.example.com/show', title: 'The Show', author: 'Host', artwork: 'https://img.example.com/s.jpg', podcastGuid: SHOW_A };
  function discovery(episode: Record<string, unknown> | null = { guid: 'ep-1', title: 'One' }) {
    const asked: string[] = [];
    const getJson = vi.fn(async (url: string) => {
      asked.push(url);
      if (url.includes('/podcasts/byguid')) return { feed };
      if (url.includes('/episodes/byguid')) return episode ? { episode } : { episode: [] };
      throw new Error('unexpected');
    });
    return { d: new Discovery({ key: 'k', secret: 's', country: 'gb' }, getJson, () => NOW), asked };
  }

  it('names the show and the episode, and keeps the answer', async () => {
    const { d, asked } = discovery();
    const got = await d.episodeByGuid(SHOW_A, 'ep-1');
    expect(got).toEqual({ show: expect.objectContaining({ feedUrl: 'https://feeds.example.com/show', title: 'The Show', podcastGuid: SHOW_A, source: 'podcastindex' }), episode: { guid: 'ep-1', title: 'One' } });
    expect(asked[1]).toContain('/episodes/byguid?guid=ep-1&feedid=42');
    await d.episodeByGuid(SHOW_A, 'ep-1');
    expect(asked).toHaveLength(2);
  });

  it('an episode it has under another guid, or none: null; nonsense ids are not asked about', async () => {
    expect(await discovery({ guid: 'other', title: 'X' }).d.episodeByGuid(SHOW_A, 'ep-1')).toBeNull();
    expect(await discovery(null).d.episodeByGuid(SHOW_A, 'ep-1')).toBeNull();
    const { d, asked } = discovery();
    expect(await d.episodeByGuid('not-a-uuid', 'ep-1')).toBeNull();
    expect(await d.episodeByGuid(SHOW_A, 'a\u0000b')).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it('reads at most 256 KB of each answer, and keeps only short pieces of it', async () => {
    const sizes: (number | undefined)[] = [];
    const long = 'x'.repeat(5000);
    const getJson = vi.fn(async (url: string, _h?: Record<string, string>, _t?: number, _s?: AbortSignal, maxBytes?: number) => {
      sizes.push(maxBytes);
      return url.includes('/podcasts/') ? { feed: { ...feed, title: long, author: long, description: long } } : { episode: { guid: 'ep-1', title: long, description: long } };
    });
    const got = (await new Discovery({ key: 'k', secret: 's', country: 'gb' }, getJson, () => NOW).episodeByGuid(SHOW_A, 'ep-1'))!;
    expect(sizes).toEqual([BY_GUID_MAX_BYTES, BY_GUID_MAX_BYTES]);
    expect(BY_GUID_MAX_BYTES).toBe(256 * 1024);
    expect(got.show.title.length).toBeLessThanOrEqual(300);
    expect(got.show.author.length).toBeLessThanOrEqual(300);
    expect(got.episode.title.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(got)).not.toContain('x'.repeat(301));
    const huge = vi.fn(async () => ({ feed: { ...feed, url: `https://feeds.example.com/${'y'.repeat(3000)}` } }));
    expect(await new Discovery({ key: 'k', secret: 's', country: 'gb' }, huge, () => NOW).episodeByGuid(SHOW_A, 'ep-1')).toBeNull();
  });

  it('the page gone: both requests are called off, and the episode is never asked for', async () => {
    const asked: string[] = [];
    const page = new AbortController();
    const getJson = vi.fn(async (url: string, _h?: Record<string, string>, _t?: number, signal?: AbortSignal) => {
      asked.push(url);
      if (url.includes('/podcasts/')) { page.abort(new Error('The page has gone')); expect(signal!.aborted).toBe(true); return { feed }; }
      return { episode: { guid: 'ep-1', title: 'One' } };
    });
    await expect(new Discovery({ key: 'k', secret: 's', country: 'gb' }, getJson, () => NOW).episodeByGuid(SHOW_A, 'ep-1', page.signal)).rejects.toThrow(/gone/);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('/podcasts/byguid');
    // Already gone: nothing is asked.
    await expect(new Discovery({ key: 'k', secret: 's', country: 'gb' }, getJson, () => NOW).episodeByGuid(SHOW_A, 'ep-2', page.signal)).rejects.toThrow(/gone/);
    expect(asked).toHaveLength(1);
  });

  it('a body past the cap is refused, the rest unread', async () => {
    await expect(cappedText(new Response('a'.repeat(300_000)), 256 * 1024)).rejects.toThrow(/too long/);
    await expect(cappedText(new Response('{"a":1}'), 256 * 1024)).resolves.toBe('{"a":1}');
    await expect(cappedText(new Response('x', { headers: { 'content-length': '999999' } }), 1000)).rejects.toThrow(/too long/);
  });

  it('needs a Podcast Index key', async () => {
    await expect(new Discovery({ country: 'gb' }, vi.fn()).episodeByGuid(SHOW_A, 'ep-1')).rejects.toThrow(/key/);
  });
});
