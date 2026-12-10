/**
 * A show's guid when its feed has none: the Podcasting 2.0 spec's derived one, used for comments
 * only on shows a public directory lists. A pretend relay reader: nothing here reaches a relay.
 */
import { describe, expect, it } from 'vitest';
import type { Filter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { Comments, commentTarget, LISTED_KEY, type CommentsStorage } from '../src/lib/comments.svelte.ts';
import { derivedPodcastGuid, guidAddress, PODCAST_NAMESPACE, uuidV5 } from '../src/lib/feed/podcast-guid.ts';
import type { QueryOptions, QueryResult, RelayReader } from '../src/lib/nostr/comments.ts';
import type { Episode, Show } from '../src/lib/types.ts';

describe('the derived guid (podcast namespace, UUIDv5)', () => {
  it('matches the spec’s published example', () => {
    // https://podcastindex.org/namespace/1.0#guid: mp3s.nashownotes.com/pc20rss.xml
    expect(PODCAST_NAMESPACE).toBe('ead4c236-bf58-58c6-a2c6-a6b28d128cb6');
    expect(derivedPodcastGuid('https://mp3s.nashownotes.com/pc20rss.xml')).toBe('917393e3-1b1e-5cef-ace4-edaa54e1f810');
    expect(derivedPodcastGuid('http://mp3s.nashownotes.com/pc20rss.xml')).toBe('917393e3-1b1e-5cef-ace4-edaa54e1f810');
    expect(derivedPodcastGuid('mp3s.nashownotes.com/pc20rss.xml')).toBe('917393e3-1b1e-5cef-ace4-edaa54e1f810');
  });

  it('is plain UUIDv5 (RFC 9562’s own example), over the address without scheme or trailing slashes', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(guidAddress('https://feeds.example.com/show//')).toBe('feeds.example.com/show');
    expect(derivedPodcastGuid('https://feeds.example.com/show/')).toBe(derivedPodcastGuid('feeds.example.com/show'));
    expect(derivedPodcastGuid('')).toBe('');
  });
});

class MemoryStorage implements CommentsStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}
class FakeReader implements RelayReader {
  asked: Filter[][] = [];
  relays: string[][] = [];
  events: ReturnType<typeof finalizeEvent>[];
  constructor(events: ReturnType<typeof finalizeEvent>[] = []) { this.events = events; }
  async query(relays: string[], filters: Filter[], _options: QueryOptions): Promise<QueryResult> {
    this.asked.push(filters);
    this.relays.push(relays);
    return { events: filters.some((f) => f.kinds?.includes(0)) ? [] : this.events, complete: true };
  }
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

const ITEM_GUID = 'episode-42@feeds.example.com';
const FEED_GUID = 'c90e609a-df1e-596a-bd5e-57bcc8aad6cc';
const show = (key: string, podcastGuid?: string) => ({ key, feedUrl: key, title: 'A Show', author: '', image: '', description: '', link: '', ...(podcastGuid ? { podcastGuid } : {}) }) as Show;
const ep = (s: Show): Episode => ({ id: `${s.key}\u0001${ITEM_GUID}`, showKey: s.key, guid: ITEM_GUID, title: 'Episode 42', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://cdn.example.com/42.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false });
const comment = (showGuid: string, text: string) => finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000) - 60, tags: [['i', `podcast:item:guid:${ITEM_GUID}`], ['i', `podcast:guid:${showGuid}`]], content: text }, generateSecretKey());
const store = (reader: RelayReader, storage = new MemoryStorage()) => new Comments({ storage, relays: () => ['wss://relay.example.com'], reader });

describe('comments on a show whose feed has no podcast:guid', () => {
  it('from a directory: asked about with the derived guid, and its comments found', async () => {
    const s = show('https://feeds.example.com/a-show/');
    const derived = derivedPodcastGuid(s.key);
    const reader = new FakeReader([comment(derived, 'Great episode'), comment(FEED_GUID, 'Another show’s')]);
    const c = store(reader);
    c.markListed(s.key, 'itunes');
    const h = c.open(ep(s), s);
    await settle();
    expect(h.state.status).toBe('ready');
    expect(h.state.comments.map((x) => x.text)).toEqual(['Great episode']);
    // What is asked is the episode's id, as ever; the show's id is matched here. Fountain's
    // relay (where most such comments are) is read from as well as the configured one.
    expect(reader.asked[0]![0]!['#i']).toEqual([`podcast:item:guid:${ITEM_GUID}`]);
    expect(reader.relays[0]).toEqual(['wss://relay.example.com', 'wss://relay.fountain.fm']);
  });

  it('from Podcast Index with its own podcastGuid: that one, not the derived', async () => {
    const s = show('https://feeds.example.com/b-show');
    const pi = 'AAAAAAAA-BBBB-5CCC-8DDD-EEEEEEEEEEEE';
    const t = show('https://feeds.example.com/c-show');
    const reader = new FakeReader([comment(pi.toLowerCase(), 'Directory’s'), comment(derivedPodcastGuid(s.key), 'Derived'), comment(derivedPodcastGuid(t.key), 'Derived C')]);
    const c = store(reader);
    c.markListed(s.key, 'podcastindex', pi);
    const h = c.open(ep(s), s);
    await settle();
    expect(h.state.comments.map((x) => x.text)).toEqual(['Directory’s']);
    // Something not a UUID from a directory is not kept: the derived one instead.
    c.markListed(t.key, 'podcastindex', 'not-a-guid');
    const ht = c.open(ep(t), t);
    await settle();
    expect(ht.state.comments.map((x) => x.text)).toEqual(['Derived C']);
  });

  it('added by address (OPML, typed), even with comments turned on: never sends a derived guid', async () => {
    const s = show('https://members.example.com/feed/abc123token');
    const reader = new FakeReader([comment(derivedPodcastGuid(s.key), 'x')]);
    const c = store(reader);
    expect(c.open(ep(s), s).state.status).toBe('show-off');
    c.setShowAllowed(s.key, true);
    expect(c.open(ep(s), s).state.status).toBe('unavailable');
    await settle();
    expect(reader.asked).toHaveLength(0); // nothing sent at all
    // And the target alone (no listed guid given) has nothing to ask.
    expect(commentTarget(ep(s), s)).toBeNull();
  });

  it('a feed’s own guid always beats a derived or directory one', async () => {
    const s = show('https://feeds.example.com/d-show', FEED_GUID);
    const reader = new FakeReader([comment(FEED_GUID, 'Feed’s'), comment('aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee', 'Directory’s'), comment(derivedPodcastGuid(s.key), 'Derived')]);
    const storage = new MemoryStorage();
    const c = store(reader, storage);
    c.markListed(s.key, 'podcastindex', 'aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee');
    const h = c.open(ep(s), s);
    await settle();
    expect(h.state.comments.map((x) => x.text)).toEqual(['Feed’s']);
    // A feed guid that can't be quoted (not a UUID) isn't replaced by a derived one either.
    const odd = show('https://feeds.example.com/e-show', 'not-a-uuid');
    c.markListed(odd.key, 'itunes');
    expect(c.open(ep(odd), odd).state.status).toBe('unavailable');
    expect(commentTarget(ep(odd), odd, derivedPodcastGuid(odd.key))).toBeNull();
    expect(JSON.parse(storage.getItem(LISTED_KEY + s.key)!).guid).toBe('aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee');
  });

  it('every other rule holds: the publisher’s no, the switch, and both ids required', async () => {
    const s = show('https://feeds.example.com/f-show');
    const reader = new FakeReader();
    const c = store(reader);
    c.markListed(s.key, 'itunes');
    c.notePublisher(s.key, true);
    expect(c.open(ep(s), s).state.status).toBe('publisher-off');
    c.notePublisher(s.key, false);
    c.setEnabled(false);
    expect(c.open(ep(s), s).state.status).toBe('off');
    c.setEnabled(true);
    // A comment with the episode's id alone (no show id) doesn't count.
    const lone = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000) - 60, tags: [['i', `podcast:item:guid:${ITEM_GUID}`]], content: 'lone' }, generateSecretKey());
    reader.events = [lone];
    const h = c.open(ep(s), s);
    await settle();
    expect(h.state.status).toBe('ready');
    expect(h.state.comments).toEqual([]);
  });
});
