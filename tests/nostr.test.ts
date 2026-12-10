/** Nostr. Every test uses MockPublisher and fake signers: nothing here reaches a relay. */
import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type EventTemplate } from 'nostr-tools/pure';
import { NostrClient, NostrNotReady, type NostrSettings, type NostrStorage, localNostrStorage } from '../src/lib/nostr/client.ts';
import { boostNote, shareNote } from '../src/lib/nostr/notes.ts';
import { MockPublisher } from '../src/lib/nostr/publisher.ts';
import { PERMISSIONS, connectBunker, looksLikePrivateKey, pairingUri, type SavedSession, type Signer } from '../src/lib/nostr/signer.ts';
import { MAX_STATUS_TTL, StatusController, clearedStatus, listeningStatus } from '../src/lib/nostr/status.ts';

const item = { title: 'Episode 7', by: 'The Example Hour', link: 'https://example.com/ep7', remainingSeconds: 600 };

describe('NIP-38 now listening', () => {
  it('uses the music slot, links the episode and expires when it ends', () => {
    const e = listeningStatus(item, 1000);
    expect(e.kind).toBe(30315);
    expect(e.tags).toEqual([['d', 'music'], ['r', 'https://example.com/ep7'], ['expiration', '1600']]);
    expect(e.content).toBe('Episode 7 – The Example Hour');
  });

  it('never claims more than 30 minutes ahead', () => {
    const e = listeningStatus({ ...item, remainingSeconds: 7200 }, 1000);
    expect(e.tags.find((t) => t[0] === 'expiration')![1]).toBe(String(1000 + MAX_STATUS_TTL));
  });

  it('clears with an empty status', () => {
    expect(clearedStatus(5)).toEqual({ kind: 30315, created_at: 5, tags: [['d', 'music']], content: '' });
  });

  it('posts on start, not on every tick, refreshes before expiry and clears on stop', async () => {
    let now = 1_000_000;
    const sent: EventTemplate[] = [];
    const c = new StatusController({ publish: async (e) => { sent.push(e); }, enabled: () => true, now: () => now });
    await c.playing({ ...item, remainingSeconds: 3600 });
    await c.playing({ ...item, remainingSeconds: 3590 });
    expect(sent).toHaveLength(1);
    now += 26 * 60_000;
    await c.playing({ ...item, remainingSeconds: 2040 });
    expect(sent).toHaveLength(1);
    now += 3.5 * 60_000;
    await c.playing({ ...item, remainingSeconds: 2000 });
    expect(sent).toHaveLength(2);
    await c.playing({ ...item, title: 'Another' });
    expect(sent).toHaveLength(3);
    await c.stopped();
    expect(sent.at(-1)!.content).toBe('');
    await c.stopped();
    expect(sent).toHaveLength(4);
  });

  it('does not post over and over as an episode ends', async () => {
    let now = 1_000_000_000;
    const at: number[] = [];
    const c = new StatusController({ publish: async () => { at.push(now); }, enabled: () => true, now: () => now });
    for (let left = 900; left >= 0; left -= 5, now += 5000) await c.playing({ ...item, remainingSeconds: left });
    expect(at.length).toBeLessThanOrEqual(2);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(120_000);
  });

  it('clears after a long pause, but not if playback resumes', async () => {
    const timers: (() => void)[] = [];
    const sent: EventTemplate[] = [];
    const c = new StatusController({ publish: async (e) => { sent.push(e); }, enabled: () => true, setTimer: (fn) => timers.push(fn), clearTimer: () => { timers.length = 0; } });
    await c.playing(item);
    c.paused();
    await c.playing(item);
    expect(timers).toHaveLength(0);
    c.paused();
    timers[0]!();
    await Promise.resolve(); await Promise.resolve();
    expect(sent.at(-1)!.content).toBe('');
  });

  it('posts nothing while sharing is off', async () => {
    const publish = vi.fn();
    const c = new StatusController({ publish, enabled: () => false });
    await c.playing(item);
    await c.stopped();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('notes', () => {
  it('shares an episode with the time and NIP-73 ids', () => {
    const n = shareNote({ ...item, position: 754, itemGuid: 'ep-7', showGuid: 'show-guid' }, 10);
    expect(n.kind).toBe(1);
    expect(n.content).toBe('Listening to “Episode 7” from The Example Hour (at 12:34)\n\nhttps://example.com/ep7');
    expect(n.tags).toContainEqual(['i', 'podcast:item:guid:ep-7', 'https://example.com/ep7']);
    expect(n.tags).toContainEqual(['k', 'podcast:guid']);
  });

  it('boost notes carry the amount and message', () => {
    const n = boostNote(item, 2100, 'Loved it', 10);
    expect(n.content).toContain('2,100 sats');
    expect(n.content).toContain('“Loved it”');
  });
});

describe('remote signer only', () => {
  it('refuses private keys outright', async () => {
    expect(looksLikePrivateKey('nsec1abcdef')).toBe(true);
    expect(looksLikePrivateKey('a'.repeat(64))).toBe(true);
    expect(looksLikePrivateKey('bunker://abc')).toBe(false);
    await expect(connectBunker('nsec1qqqqqq')).rejects.toThrow(/private key/);
    await expect(connectBunker('npub1xyz')).rejects.toThrow(/bunker/);
  });

  it('pairing URI names the app, relays and the narrow permissions', () => {
    const sk = generateSecretKey();
    const uri = new URL(pairingUri(sk, 'abc123', { relays: ['wss://relay.example.com'], appName: 'Sofa Podcasts' }));
    expect(uri.protocol).toBe('nostrconnect:');
    expect(uri.host || uri.pathname.replace(/^\/\//, '')).toBe(getPublicKey(sk));
    expect(uri.searchParams.get('secret')).toBe('abc123');
    expect(uri.searchParams.get('perms')).toBe(PERMISSIONS.join(','));
    expect(uri.searchParams.get('name')).toBe('Sofa Podcasts');
  });
});

describe('NostrClient posting rules', () => {
  const userSk = generateSecretKey();
  const userPubkey = getPublicKey(userSk);
  const fakeSigner = (sk = userSk): Signer => ({ getPublicKey: async () => getPublicKey(sk), signEvent: async (t) => finalizeEvent(t, sk) });
  const saved: SavedSession = { clientSecret: '1'.repeat(64), bunker: { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey };
  const memoryStorage = (): NostrStorage & { saved: unknown } => {
    const s = { saved: null as unknown, load: () => ({ session: null, settings: { approvedAt: null, shareStatus: false } as NostrSettings }), save(session: SavedSession | null, settings: NostrSettings) { s.saved = { session, settings }; } };
    return s;
  };

  it('posts nothing until paired and approved', async () => {
    const pub = new MockPublisher();
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://relay.example.com'], () => fakeSigner());
    await expect(client.publish(shareNote(item, 1))).rejects.toThrow(NostrNotReady);
    client.adopt(fakeSigner(), saved);
    await expect(client.publish(shareNote(item, 1))).rejects.toThrow(/approved/);
    expect(pub.sent).toHaveLength(0);
    client.approve();
    const { event } = await client.publish(shareNote(item, 1));
    expect(verifyEvent(event)).toBe(true);
    expect(pub.sent).toHaveLength(1);
  });

  it('refuses an event signed by someone else', async () => {
    const client = new NostrClient(memoryStorage(), new MockPublisher(), () => ['wss://r.example'], () => fakeSigner(generateSecretKey()));
    client.adopt(fakeSigner(generateSecretKey()), saved);
    client.approve();
    await expect(client.publish(shareNote(item, 1))).rejects.toThrow(/someone else/);
  });

  it('status sharing needs pairing, approval and the switch; unpair forgets approval', async () => {
    const client = new NostrClient(memoryStorage(), new MockPublisher(), () => [], () => fakeSigner());
    client.setShareStatus(true);
    expect(client.statusAllowed).toBe(false);
    client.adopt(fakeSigner(), saved);
    client.approve();
    expect(client.statusAllowed).toBe(true);
    await client.unpair();
    expect(client.approved).toBe(false);
    expect(client.statusAllowed).toBe(false);
  });

  it('saved sessions hold no user secret and survive reloads', () => {
    const map = new Map<string, string>();
    const storage = localNostrStorage({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    storage.save(saved, { approvedAt: 5, shareStatus: true });
    expect(storage.load()).toEqual({ session: saved, settings: { approvedAt: 5, shareStatus: true } });
    expect([...map.values()].join()).not.toMatch(/nsec/);
  });
});
