// The real storage adapter (IndexedDB, here fake-indexeddb): a confirm's check and write happen in
// one transaction, and it resolves only once that write has committed.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { TipFeedChanged, TipFeeds } from '../src/lib/feed/tip-feeds.ts';
import { idbKV } from '../src/lib/kv.ts';

const A = 'https://a.example.com/feed.xml', B = 'https://b.example.com/feed.xml';
let n = 0;
const fresh = () => idbKV(`tip-feeds-test-${++n}`);

describe('idbKV.swap', () => {
  it('saves only when what is saved passes the check, and says so after it has committed', async () => {
    const kv = fresh();
    expect(await kv.swap('k', (now) => now === undefined, { v: 1 })).toBe(true);
    expect(await kv.get('k')).toEqual({ v: 1 });
    expect(await kv.swap('k', (now) => now === undefined, { v: 2 })).toBe(false);
    expect(await kv.get('k')).toEqual({ v: 1 });
    // Read back through a new connection: it really is stored.
    expect(await idbKV(`tip-feeds-test-${n}`).get('k')).toEqual({ v: 1 });
  });

  it('a check that throws saves nothing and is passed on', async () => {
    const kv = fresh();
    await expect(kv.swap('k', () => { throw new Error('bad'); }, 1)).rejects.toThrow('bad');
    expect(await kv.get('k')).toBeUndefined();
  });
});

describe('confirmed tip feeds on IndexedDB', () => {
  it('first use, then an explicit switch B → A, and a stale prompt refused', async () => {
    const tips = new TipFeeds(fresh());
    // First use: nothing saved, the prompt was based on nothing.
    await tips.confirm('show', { finalUrl: B, feedGuid: 'gb' }, undefined);
    const b = await tips.get('show');
    expect(b).toMatchObject({ finalUrl: B, feedGuid: 'gb' });
    // The owner, asked about A with B saved, chooses A.
    await tips.confirm('show', { finalUrl: A }, b);
    const a = await tips.get('show');
    expect(a).toMatchObject({ finalUrl: A });
    expect(a!.feedGuid).toBeUndefined();
    // A prompt still based on B (or on nothing): refused, A stays.
    await expect(tips.confirm('show', { finalUrl: B }, b)).rejects.toBeInstanceOf(TipFeedChanged);
    await expect(tips.confirm('show', { finalUrl: B }, undefined)).rejects.toBeInstanceOf(TipFeedChanged);
    expect(await tips.get('show')).toEqual(a);
  });
});
