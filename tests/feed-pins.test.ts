// A show's feed identity is pinned once, kept apart from the show, and only ever marked moved.
// The reviewers' replays: upgrades from saved data, a queued-only show across a restart, a pin
// with no guid, a move seen by the payment read, and a large feed parsed once.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.ts';
import { parseFeed } from '../src/lib/feed/parse.ts';
import { boostDetails } from '../src/lib/feed/payment-details.ts';
import { memoryKV, type KV } from '../src/lib/kv.ts';
import { Library, loadFeedViaServer } from '../src/lib/library/library.svelte.ts';
import type { Episode, Show } from '../src/lib/types.ts';

const NS = 'https://podcastindex.org/namespace/1.0';
const SUB = 'https://subscribe.example.com/show';
const A = 'https://a.example.com/feed.xml', B = 'https://b.example.com/feed.xml';
const block = (who: string) => `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="${who}" type="lnaddress" address="${who.toLowerCase()}@pay.example.com" split="100"/></podcast:value>`;
const item = (title = 'Episode 1') => `<item><title>${title}</title><guid>interview</guid><pubDate>${new Date(Date.UTC(2026, 0, 1)).toUTCString()}</pubDate><enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item>`;
const feed = ({ guid, who = 'Alice', title = 'Episode 1' }: { guid?: string; who?: string; title?: string } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:podcast="${NS}"><channel><title>Show</title>${guid ? `<podcast:guid>${guid}</podcast:guid>` : ''}${block(who)}${item(title)}</channel></rss>`;
const SHOW_A = feed({ guid: 'guid-a' });
const SHOW_B = feed({ guid: 'guid-b', who: 'Bob', title: 'Episode 1 for member sampleMember42' });
const pay = (r: ReturnType<typeof boostDetails>) => (r.found ? r.value?.recipients.map((x) => x.address) : r.reason);
const settle = () => new Promise((r) => setTimeout(r, 0));

/** The subscription's address leads to whatever `answer` says. */
function serve(text: string, finalUrl: string) {
  const answer = { text, finalUrl };
  const spy = vi.spyOn(api, 'fetchFeed').mockImplementation(async () => ({ ...answer }));
  return { answer, spy };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('pinned once, kept apart from the show', () => {
  it('the first read pins the address and the strict guid; refreshes never change it; another address marks it moved, for good', async () => {
    const { answer } = serve(SHOW_A, A);
    const lib = new Library(memoryKV());
    await lib.load();
    await lib.subscribe(await lib.openShow(SUB));
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' });
    expect(lib.pin(SUB)!.firstSeen).toBeGreaterThan(0);
    await lib.refreshAll();
    expect(lib.pin(SUB)!.moved).toBeUndefined();
    // The reviewer's case: A's episode queued, the subscription now leads to B, a refresh.
    const fromA = lib.episodes[SUB]![0]!;
    lib.addToQueue(fromA);
    Object.assign(answer, { text: SHOW_B, finalUrl: B });
    await lib.refreshAll();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a', moved: true });
    expect(lib.show(SUB)!.finalUrl).toBe(B); // only what the last read said
    // The saved copy isn't rewritten by a read that isn't the pinned feed.
    expect(lib.queue[0]!.title).toBe('Episode 1');
    for (const episode of [fromA, lib.queue[0]!]) expect(pay(boostDetails({ xml: SHOW_B, finalUrl: B }, lib.pin(SUB), episode))).toBe('moved');
    // Back at A: still moved.
    Object.assign(answer, { text: SHOW_A, finalUrl: A });
    await lib.refreshAll();
    expect(lib.pin(SUB)!.moved).toBe(true);
  });

  it('a pin with no guid takes the first strict guid seen at its address; a later, different one marks it moved (none → A → B)', async () => {
    const { answer } = serve(feed(), A);
    const lib = new Library(memoryKV());
    await lib.load();
    await lib.subscribe(await lib.openShow(SUB));
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A });
    expect(lib.pin(SUB)!.feedGuid).toBeUndefined();
    answer.text = SHOW_A;
    await lib.refreshAll();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' });
    expect(lib.pin(SUB)!.moved).toBeUndefined();
    answer.text = feed({ guid: 'guid-b', who: 'Bob' }); // same address, another publisher
    await lib.refreshAll();
    expect(lib.pin(SUB)).toMatchObject({ feedGuid: 'guid-a', moved: true });
    expect(pay(boostDetails({ xml: answer.text, finalUrl: A }, lib.pin(SUB), lib.episodes[SUB]![0]!))).toBe('moved');
    // A guid going missing (a feed briefly not well-formed) is no move.
    const other = new Library(memoryKV());
    answer.text = SHOW_A;
    await other.load();
    await other.subscribe(await other.openShow(SUB));
    answer.text = feed();
    await other.refreshAll();
    expect(other.pin(SUB)!.moved).toBeUndefined();
  });

  it('a move seen only by the payment read is kept in the pin, and saved', async () => {
    serve(SHOW_A, A);
    const kv = memoryKV();
    const lib = new Library(kv);
    await lib.load();
    await lib.subscribe(await lib.openShow(SUB));
    expect(lib.observe(SUB, { finalUrl: B, feedGuid: 'guid-b' })).toBe(false);
    expect(lib.pin(SUB)!.moved).toBe(true);
    expect(lib.observe(SUB, { finalUrl: A, feedGuid: 'guid-a' })).toBe(false); // back at A: still moved
    await settle();
    const again = new Library(kv);
    await again.load();
    expect(again.pin(SUB)).toMatchObject({ finalUrl: A, moved: true });
    // A payment read never makes a pin.
    expect(again.observe('https://never.example.com/feed', { finalUrl: A })).toBe(false);
    expect(again.pin('https://never.example.com/feed')).toBeUndefined();
  });
});

describe('across a restart', () => {
  it('a queued-only show keeps its pin: unchanged A is tippable; after a move it isn’t, and the queued copy isn’t rewritten', async () => {
    const { answer } = serve(SHOW_A, A);
    const kv = memoryKV();
    const lib = new Library(kv);
    await lib.load();
    const opened = await lib.openShow(SUB); // looked at, not subscribed
    lib.addToQueue(opened.episodes[0]!);
    await lib.flush();
    await settle();
    const restarted = new Library(kv);
    await restarted.load();
    expect(restarted.show(SUB)).toBeUndefined(); // the show itself is gone...
    expect(restarted.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' }); // ...its pin isn't
    const queued = restarted.queue[0]!;
    expect(pay(boostDetails({ xml: SHOW_A, finalUrl: A }, restarted.pin(SUB), queued))).toEqual(['alice@pay.example.com']);
    // Opened again after it moved.
    Object.assign(answer, { text: SHOW_B, finalUrl: B });
    await restarted.openShow(SUB);
    expect(restarted.pin(SUB)).toMatchObject({ finalUrl: A, moved: true });
    expect(restarted.queue[0]!.title).toBe('Episode 1');
    expect(pay(boostDetails({ xml: SHOW_B, finalUrl: B }, restarted.pin(SUB), restarted.queue[0]!))).toBe('moved');
  });

  it('a pin nothing refers to any more is forgotten at the next start', async () => {
    serve(SHOW_A, A);
    const kv = memoryKV();
    const lib = new Library(kv);
    await lib.load();
    await lib.openShow(SUB);
    expect(lib.pin(SUB)).toBeDefined();
    await settle();
    const restarted = new Library(kv);
    await restarted.load();
    expect(restarted.pin(SUB)).toBeUndefined();
  });
});

describe('the upgrade: pins from what was saved, never from a fresh read', () => {
  const OLD_SHOW = (extra: Partial<Show> & Record<string, unknown>) => ({ ...parseFeed(SHOW_A, SUB).show, ...extra });
  async function saved(kv: KV, show: Record<string, unknown>, queued?: Episode) {
    await kv.set('shows', { [SUB]: show });
    await kv.set(`episodes:${SUB}`, parseFeed(SHOW_A, SUB).episodes);
    if (queued) await kv.set('queue', [queued]);
  }

  it('the reviewer’s case: A saved (address and a leniently read guid), the subscription now redirects to B: pinned to A, and the refresh marks it moved', async () => {
    const kv = memoryKV();
    const queued = { ...parseFeed(SHOW_A, SUB).episodes[0]!, feed: { finalUrl: A, feedGuid: 'lenient-guid' } };
    await saved(kv, OLD_SHOW({ finalUrl: A, feedGuid: 'lenient-guid' }), queued);
    serve(SHOW_B, B);
    const lib = new Library(kv);
    await lib.load();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A });
    expect(lib.pin(SUB)!.feedGuid).toBeUndefined(); // the old guid isn't trusted: not yet known
    await lib.refreshAll();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, moved: true });
    expect(lib.queue[0]!.title).toBe('Episode 1');
    expect(pay(boostDetails({ xml: SHOW_B, finalUrl: B }, lib.pin(SUB), lib.queue[0]!))).toBe('moved');
  });

  it('an address only on a saved episode copy is enough; with A unchanged it is tippable and takes A’s strict guid', async () => {
    const kv = memoryKV();
    await saved(kv, OLD_SHOW({}), { ...parseFeed(SHOW_A, SUB).episodes[0]!, feed: { finalUrl: A } });
    serve(SHOW_A, A);
    const lib = new Library(kv);
    await lib.load();
    await lib.refreshAll();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' });
    expect(pay(boostDetails({ xml: SHOW_A, finalUrl: A }, lib.pin(SUB), lib.queue[0]!))).toEqual(['alice@pay.example.com']);
  });

  it('a test version’s strict pin is kept, moved included', async () => {
    const kv = memoryKV();
    await saved(kv, OLD_SHOW({ finalUrl: B, pinned: { finalUrl: A, feedGuid: 'guid-a' }, moved: true }));
    serve(SHOW_A, A);
    const lib = new Library(kv);
    await lib.load();
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: A, feedGuid: 'guid-a', moved: true });
  });

  it('nothing saved about where it came from (this version’s main): no pin from a read, so no tips until the owner confirms one (or starts afresh)', async () => {
    const kv = memoryKV();
    await saved(kv, OLD_SHOW({}));
    serve(SHOW_B, B); // wherever it leads now is not taken as the owner's choice
    const lib = new Library(kv);
    await lib.load();
    await lib.refreshAll();
    expect(lib.pin(SUB)!.finalUrl).toBeUndefined();
    expect(pay(boostDetails({ xml: SHOW_B, finalUrl: B }, lib.pin(SUB), lib.episodes[SUB]![0]!))).toBe('not-pinned');
    // The owner's choice: confirming a read (Boost does this, with its own read)...
    expect(lib.confirmPin(SUB, { finalUrl: B, feedGuid: 'guid-b' })).toBe(true);
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: B, feedGuid: 'guid-b' });
    expect(lib.confirmPin(SUB, { finalUrl: A })).toBe(false); // never over a pin that knows its address
    // ...or starting afresh: unsubscribed with nothing saved of it, then subscribed again.
    await lib.unsubscribe(SUB);
    await lib.subscribe(await lib.openShow(SUB));
    expect(lib.pin(SUB)).toMatchObject({ finalUrl: B, feedGuid: 'guid-b' });
  });

  it('subscribing again while a saved episode keeps the old record pins nothing: only confirming does; never for a moved show', async () => {
    const kv = memoryKV();
    await saved(kv, OLD_SHOW({}), parseFeed(SHOW_A, SUB).episodes[0]!);
    serve(SHOW_A, A);
    const lib = new Library(kv);
    await lib.load();
    await lib.unsubscribe(SUB);
    expect(lib.pin(SUB)).toEqual({ firstSeen: expect.any(Number) }); // kept: Up next still has its episode
    const read = await lib.openShow(SUB);
    expect(lib.pin(SUB)!.finalUrl).toBeUndefined(); // a read alone doesn't
    await lib.subscribe(read);
    expect(lib.pin(SUB)!.finalUrl).toBeUndefined();
    lib.pins = { [SUB]: { firstSeen: 1, moved: true } };
    expect(lib.confirmPin(SUB, { finalUrl: A })).toBe(false);
    expect(lib.pin(SUB)).toEqual({ firstSeen: 1, moved: true });
  });
});

describe('the library’s one bounded parse', () => {
  it('a 5.9 MB feed is parsed once, within the cap, and its strict guid read from that parse', async () => {
    const items = Array.from({ length: 6000 }, (_, i) => `<item><title>Episode ${i}</title><guid>g${i}</guid><pubDate>${new Date(Date.UTC(2026, 0, 1) - i * 3_600_000).toUTCString()}</pubDate><description>${'x'.repeat(900)}</description><enclosure url="https://example.com/${i}.mp3" type="audio/mpeg"/></item>`).join('');
    const text = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:podcast="${NS}"><channel><title>Big</title><podcast:guid>big-guid</podcast:guid>${items}</channel></rss>`;
    expect(text.length).toBeGreaterThan(5_800_000);
    vi.spyOn(api, 'fetchFeed').mockResolvedValue({ text, finalUrl: A });
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const parsed = await loadFeedViaServer(SUB);
    // The feed itself, as XML: once, cut to the cap (descriptions are read as HTML on their own).
    const asXml = parse.mock.calls.filter(([, type]) => type === 'application/xml');
    expect(asXml).toHaveLength(1);
    expect((asXml[0]![0] as string).length).toBeLessThanOrEqual(5_000_000);
    expect(parse.mock.calls.every(([source]) => (source as string).length < 100_000 || source === asXml[0]![0])).toBe(true);
    expect(parsed.show).toMatchObject({ finalUrl: A, feedGuid: 'big-guid' });
  });

  it('the strict guid only from XML as written: a feed the reader had to repair gives none', () => {
    const undeclared = `<?xml version="1.0"?><rss version="2.0"><channel><title>S</title><podcast:guid>g</podcast:guid>${item()}</channel></rss>`;
    expect(parseFeed(undeclared, SUB).show.feedGuid).toBeUndefined();
    expect(parseFeed(SHOW_A, SUB).show.feedGuid).toBe('guid-a');
  });
});
