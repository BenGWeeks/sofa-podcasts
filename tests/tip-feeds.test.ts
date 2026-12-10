// Which feed gets a show's tips is only ever what the owner confirmed in Boost. The library never
// writes it (no pin from a read, no upgrade, no pruning), old records are not read, and a confirm
// is saved before it counts. Also: the library's trimmed feed stays within its budget.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api.ts';
import { trimFeed } from '../src/lib/feed/parse.ts';
import { TipFeedChanged, TipFeeds } from '../src/lib/feed/tip-feeds.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { Library } from '../src/lib/library/library.svelte.ts';

const NS = 'https://podcastindex.org/namespace/1.0';
const A = 'https://a.example.com/feed.xml';
const FEED = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:podcast="${NS}"><channel><title>Show</title><podcast:guid>guid-a</podcast:guid><item><title>E</title><guid>e</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item></channel></rss>`;

afterEach(() => { vi.restoreAllMocks(); });

describe('the confirmed feeds', () => {
  it('a confirm resolves once it is saved, and is read back as saved; another show has none', async () => {
    const tips = new TipFeeds(memoryKV());
    expect(await tips.get('show')).toBeUndefined();
    await tips.confirm('show', { finalUrl: A, feedGuid: 'guid-a' }, await tips.get('show'));
    expect(await tips.get('show')).toMatchObject({ finalUrl: A, feedGuid: 'guid-a' });
    expect(await tips.get('other')).toBeUndefined();
    await tips.confirm('show', { finalUrl: A }, await tips.get('show')); // confirmed again, now with no guid: replaced
    expect((await tips.get('show'))!.feedGuid).toBeUndefined();
  });

  it('a confirm saves only over what the owner was asked about: if another was confirmed meanwhile, nothing is saved', async () => {
    const tips = new TipFeeds(memoryKV());
    const B = 'https://b.example.com/feed.xml';
    // A first-time prompt for A, while B gets confirmed elsewhere.
    await tips.confirm('show', { finalUrl: B }, undefined);
    await expect(tips.confirm('show', { finalUrl: A }, undefined)).rejects.toBeInstanceOf(TipFeedChanged);
    expect((await tips.get('show'))!.finalUrl).toBe(B);
    // A prompt based on an older confirmation: refused too; based on the current one: saved.
    const b = await tips.get('show');
    await tips.confirm('show', { finalUrl: A, feedGuid: 'g' }, b);
    await expect(tips.confirm('show', { finalUrl: B }, b)).rejects.toBeInstanceOf(TipFeedChanged);
    expect(await tips.get('show')).toMatchObject({ finalUrl: A, feedGuid: 'g' });
  });

  it('a confirm that can’t be saved throws (nothing counts as confirmed)', async () => {
    const kv = memoryKV();
    kv.swap = async () => { throw new Error('quota'); };
    const tips = new TipFeeds(kv);
    await expect(tips.confirm('show', { finalUrl: A }, undefined)).rejects.toThrow('quota');
    expect(await tips.get('show')).toBeUndefined();
  });

  it('only https, and only well-formed records; earlier test versions’ pins are not read', async () => {
    const kv = memoryKV();
    await kv.set('pins', { show: { finalUrl: A, feedGuid: 'guid-a', firstSeen: 1 } });
    await kv.set('tip-feed:odd', { finalUrl: 'http://a.example.com/feed.xml', confirmedAt: 1 });
    const tips = new TipFeeds(kv);
    expect(await tips.get('show')).toBeUndefined();
    expect(await tips.get('odd')).toBeUndefined();
    await expect(tips.confirm('show', { finalUrl: 'http://a.example.com/feed.xml' }, await tips.get('show'))).rejects.toThrow();
  });

  it('the library never writes one: subscribing, refreshing and unsubscribing leave no confirmed feed', async () => {
    const kv = memoryKV();
    vi.spyOn(api, 'fetchText').mockResolvedValue(FEED);
    const lib = new Library(kv);
    await lib.load();
    const opened = await lib.openShow('https://subscribe.example.com/show');
    await lib.subscribe(opened);
    await lib.refreshAll();
    await lib.unsubscribe(opened.show.key);
    expect(await kv.list('tip-feed:')).toEqual({});
    expect(await kv.get('pins')).toBeUndefined();
    expect(await new TipFeeds(kv).get(opened.show.key)).toBeUndefined();
  });
});

describe('the library’s trimmed feed', () => {
  it('stays within its budget with a long channel tail after the last episode', () => {
    const items = Array.from({ length: 1200 }, (_, i) => `<item><title>Episode ${i}</title><guid>g${i}</guid><pubDate>${new Date(Date.UTC(2026, 0, 1) - i * 3_600_000).toUTCString()}</pubDate><description>${'x'.repeat(900)}</description></item>`).join('');
    const tail = `<podcast:funding url="https://example.com/">${'y'.repeat(90_000)}</podcast:funding></channel></rss>`;
    const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:podcast="${NS}"><channel><title>Big</title>${items}${tail}`;
    expect(xml.length).toBeGreaterThan(1_000_000);
    const trimmed = trimFeed(xml, 1_000_000);
    expect(trimmed.length).toBeLessThanOrEqual(1_000_000);
    expect(trimmed.endsWith(tail)).toBe(true);
  });
});
