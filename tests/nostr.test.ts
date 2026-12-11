/** Nostr. Every test uses MockPublisher and fake signers: nothing here reaches a relay. */
import { describe, expect, it, vi } from 'vitest';
import { BunkerSigner } from 'nostr-tools/nip46';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type EventTemplate } from 'nostr-tools/pure';
import { NostrCancelled, NostrClient, NostrNotReady, PHONE_NOT_ANSWERING, PhoneNotAnswering, TooManyAccounts, type NostrSettings, type NostrStorage, localNostrStorage } from '../src/lib/nostr/client.ts';
import { boostNote, shareNote } from '../src/lib/nostr/notes.ts';
import { MockPublisher } from '../src/lib/nostr/publisher.ts';
import { FakePool, codeParts, deliver, fakePool, phoneAnswer } from './pairing-fakes.ts';
import { PERMISSIONS, pinnedSigner, connectBunker, looksLikePrivateKey, pairingUri, startPairing, type SavedSession, type Signer } from '../src/lib/nostr/signer.ts';
import { MAX_STATUS_TTL, StatusController, clearedStatus, listeningStatus } from '../src/lib/nostr/status.ts';

const item = { title: 'Episode 7', by: 'The Example Hour', remainingSeconds: 600 };
const shared = { ...item, link: 'https://example.com/ep7' };

describe('NIP-38 now listening', () => {
  it('uses the music slot, names the episode and expires when it ends', () => {
    const e = listeningStatus(item, 1000);
    expect(e.kind).toBe(30315);
    expect(e.tags).toEqual([['d', 'music'], ['expiration', '1600']]);
    expect(e.content).toBe('Episode 7 – The Example Hour');
  });

  it('never carries a web address, whatever the titles hold', () => {
    const addresses = ['https://paid.example/u/abc', 'HTTP://paid.example', 'feed://paid.example/abc', '(https://me:pw@paid.example/x?token=abc)', 'www.paid.example', 'paid.example/u/abc', 'me:pw@paid.example/abc', 'paid.example?token=abc', 'paid.example:8080/abc', 'see:https://paid.example/abc', 'abc@paid.example', '192.168.1.8/listen/abc', 'abc.paid.example/', 'token=abc', 'abc4f9d27e61b8035d2ca7'];
    for (const address of addresses) {
      for (const [title, by, text] of [[`One ${address} two`, 'Show', 'Show'], ['One', `Show ${address}`, 'One'], [address, 'Show', 'Show'], [`One\n${address}`, '', 'A podcast'], [address, address, 'A podcast']] as const) {
        const e = listeningStatus({ title, by, remainingSeconds: 600 }, 1000);
        expect(e.content, address).toBe(text);
        expect(JSON.stringify(e), address).not.toMatch(/paid\.example|abc/i);
        expect(e.tags.map(([name]) => name)).toEqual(['d', 'expiration']);
      }
    }
    expect(listeningStatus({ title: '9/11, and/or 3.5/10: Booking.com & Node.js', by: 'U.S. News', remainingSeconds: 1 }, 1).content).toBe('9/11, and/or 3.5/10: Booking.com & Node.js – U.S. News');
    for (const title of ['AC/DC and Booking.com: the story', 'Who owns Booking.com?', 'Live @ the Apollo', 'Episode 730: Watergate (Part 2)', 'S02E14 - Antidisestablishmentarianism', '2026-12-10 | Q&A'])
      expect(listeningStatus({ title, by: 'Show', remainingSeconds: 1 }, 1).content).toBe(`${title} – Show`);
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
  it('shares an episode with the time, as plain text: no link, no tags', () => {
    const n = shareNote({ title: item.title, by: item.by, position: 754 }, 10);
    expect(n.kind).toBe(1);
    expect(n.content).toBe('Listening to “Episode 7” from The Example Hour (at 12:34)');
    expect(n.tags).toEqual([]);
  });

  it('boost notes carry only the titles, the amount and the message: no link, no ids, no tags', () => {
    const n = boostNote({ title: shared.title, by: shared.by }, 2100, 'Loved it', 10);
    expect(n.content).toBe(`Boosted “${shared.title}” from ${shared.by} with 2,100 sats\n\n“Loved it”`);
    expect(n.tags).toEqual([]);
    expect(boostNote(undefined, 21, '', 10).content).toBe('Boosted a podcast episode with 21 sats');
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
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(NostrNotReady);
    client.adopt(fakeSigner(), saved);
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(/approved/);
    expect(pub.sent).toHaveLength(0);
    client.approve();
    const { event } = await client.publish(shareNote(shared, 1));
    expect(verifyEvent(event)).toBe(true);
    expect(pub.sent).toHaveLength(1);
  });

  it('asks stillFor at the last moment, after signing: false, and nothing is posted', async () => {
    const pub = new MockPublisher();
    let signed!: () => void;
    const slow: Signer = { getPublicKey: async () => getPublicKey(userSk), signEvent: (t) => new Promise((resolve) => { signed = () => resolve(finalizeEvent(t, userSk)); }) };
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://relay.example.com'], () => slow);
    client.adopt(slow, saved);
    client.approve();
    let still = true;
    const stillFor = vi.fn(() => still);
    const posting = client.publish(shareNote(shared, 1), { stillFor });
    await new Promise((r) => setTimeout(r, 0));
    expect(stillFor).not.toHaveBeenCalled(); // not before signing
    still = false; // the account changed while the signer was asked
    signed();
    await expect(posting).rejects.toThrow(/signed-in account changed/);
    expect(pub.sent).toHaveLength(0);
  });

  it('refuses an event signed by someone else', async () => {
    const client = new NostrClient(memoryStorage(), new MockPublisher(), () => ['wss://r.example'], () => fakeSigner(generateSecretKey()));
    client.adopt(fakeSigner(generateSecretKey()), saved);
    client.approve();
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(/someone else/);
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
    expect(storage.load()).toEqual({ session: saved, settings: { approvedAt: 5, shareStatus: true }, others: [] });
    expect([...map.values()].join()).not.toMatch(/nsec/);
  });

  it.each([
    ['another kind', { kind: 3 }], ['other words', { content: 'Buy this' }], ['extra tags', { tags: [['p', 'someone']] }], ['another time', { created_at: 2 }],
  ])('refuses an event the signer changed: %s', async (_what, change) => {
    const pub = new MockPublisher();
    const signer: Signer = { getPublicKey: async () => userPubkey, signEvent: async (t) => finalizeEvent({ ...t, ...change }, userSk) };
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example'], () => signer);
    client.adopt(signer, saved);
    client.approve();
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(/changed the post/);
    expect(pub.sent).toHaveLength(0);
  });

  /** A signer that answers only when told to. */
  function slowSigner() {
    let sign = () => {};
    const close = vi.fn(async () => {});
    const signer: Signer = { getPublicKey: async () => userPubkey, close, signEvent: (t) => new Promise((resolve) => { sign = () => resolve(finalizeEvent(t, userSk)); }) };
    return { signer, close, sign: () => sign() };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('giving up while the signer is awaited posts nothing, even if it signs later', async () => {
    const pub = new MockPublisher(), slow = slowSigner(), stop = new AbortController();
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example']);
    client.adopt(slow.signer, saved);
    client.approve();
    const posting = client.publish(shareNote(shared, 1), { signal: stop.signal });
    stop.abort();
    await expect(posting).rejects.toThrow(NostrCancelled);
    slow.sign();
    await flush();
    expect(pub.sent).toHaveLength(0);
    await expect(client.publish(shareNote(shared, 1), { signal: stop.signal })).rejects.toThrow(NostrCancelled);
  });

  it('is asked once more right before the relays, and says when it is too late to stop', async () => {
    const pub = new MockPublisher(), stop = new AbortController(), onSending = vi.fn();
    // Given up in the very moment the signature arrives.
    const signer: Signer = { getPublicKey: async () => userPubkey, signEvent: async (t) => { const e = finalizeEvent(t, userSk); queueMicrotask(() => queueMicrotask(() => stop.abort())); return e; } };
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example']);
    client.adopt(signer, saved);
    client.approve();
    await expect(client.publish(shareNote(shared, 1), { signal: stop.signal, onSending })).rejects.toThrow(NostrCancelled);
    expect(onSending).not.toHaveBeenCalled();
    expect(pub.sent).toHaveLength(0);
    client.adopt(fakeSigner(), saved);
    client.approve(); // a new pairing is allowed again
    const late = new AbortController();
    await client.publish(shareNote(shared, 1), { signal: late.signal, onSending: () => { expect(pub.sent).toHaveLength(0); late.abort(); } });
    expect(pub.sent).toHaveLength(1);
  });

  it('sends the relays the standard fields only, whatever the signer adds', async () => {
    const pub = new MockPublisher();
    const signer: Signer = { getPublicKey: async () => userPubkey, signEvent: async (t) => Object.assign(finalizeEvent(t, userSk), { device: 'my phone' }) };
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example']);
    client.adopt(signer, saved);
    client.approve();
    await client.publish(shareNote(shared, 1));
    expect(Object.keys(pub.sent[0]!.event).sort()).toEqual(['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags']);
    expect(verifyEvent(JSON.parse(JSON.stringify(pub.sent[0]!.event)))).toBe(true);
  });

  it('a listening status still waiting for the signer is never posted once sharing is off or the phone unpaired; only the clear is', async () => {
    for (const how of ['off', 'unpaired'] as const) {
      const pub = new MockPublisher(), waiting: (() => void)[] = [];
      const signer: Signer = { getPublicKey: async () => userPubkey, signEvent: (t) => new Promise((resolve) => { waiting.push(() => resolve(finalizeEvent(t, userSk))); }) };
      const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example']);
      client.adopt(signer, saved);
      client.approve();
      client.setShareStatus(true);
      const status = new StatusController({ enabled: () => client.statusAllowed, publish: async (e, signal) => { await client.publish(e, { signal }); } });
      void status.playing(item); // with the signer
      void status.playing({ ...item, title: 'Secret' }); // behind it
      await flush();
      if (how === 'off') { client.setShareStatus(false); void status.stopped(); } else void client.unpair(status.drop());
      for (let i = 0; i < 5; i++) { for (const sign of waiting.splice(0)) sign(); await flush(); }
      expect(pub.sent.map((s) => s.event.content), how).toEqual(['']);
      // A phone paired next gets none of it either.
      client.adopt(fakeSigner(), saved);
      client.approve();
      client.setShareStatus(true);
      await flush();
      expect(pub.sent).toHaveLength(1);
    }
  });

  it('a clear that is still waiting when another account is paired is not posted by that one', async () => {
    const pub = new MockPublisher();
    let deliver = () => {};
    const client = new NostrClient(memoryStorage(), { publish: async (e, r) => { if (!pub.sent.length) await new Promise<void>((resolve) => { deliver = resolve; }); return pub.publish(e, r); } }, () => ['wss://r.example']);
    const status = new StatusController({ enabled: () => client.statusAllowed, account: () => client.session, publish: async (e, signal) => { await client.publish(e, { signal }); } });
    client.adopt(fakeSigner(), { ...saved });
    client.approve();
    client.setShareStatus(true);
    void status.playing(item); // a slow relay
    await flush();
    client.setShareStatus(false);
    void status.stopped(); // waits behind it
    void client.unpair(status.drop());
    const next = fakeSigner(), sign = vi.spyOn(next, 'signEvent');
    client.adopt(next, { ...saved });
    client.approve();
    deliver();
    await flush();
    expect(sign).not.toHaveBeenCalled();
    expect(pub.sent.map((s) => s.event.content)).not.toContain('');
  });

  it('pairing given up: a late answer pairs nothing, and its signer is closed', async () => {
    const pointer = { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: 'hush' };
    const close = vi.fn(async () => {});
    let answer = (_key: string) => {}, connected = () => {};
    const fake = () => ({ bp: { ...pointer }, close, connect: () => new Promise<void>((r) => { connected = r; }), getPublicKey: () => new Promise<string>((r) => { answer = r; }) }) as unknown as BunkerSigner;
    const fromBunker = vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation(fake);
    const scanned = startPairing({ relays: pointer.relays, appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    deliver(phoneAnswer(scanned.uri));
    await flush();
    scanned.cancel();
    await expect(scanned.session).rejects.toThrow(/cancelled/);
    expect(close).toHaveBeenCalledTimes(1);
    answer(userPubkey);
    for (const [at, how] of [() => undefined, () => connected()].entries()) {
      const stop = new AbortController();
      const typed = connectBunker(`bunker://${pointer.pubkey}?relay=wss%3A%2F%2Frelay.example.com&secret=hush`, stop.signal);
      await flush();
      how();
      await flush();
      stop.abort();
      await expect(typed).rejects.toThrow(/cancelled/);
      expect(close).toHaveBeenCalledTimes(at + 2);
    }
    fromBunker.mockRestore();
  });

  it('a new pairing replaces the old one: its signer closed, its connections gone, posting to be allowed again', async () => {
    const pool = new FakePool();
    const old = pinnedSigner(generateSecretKey(), { pubkey: getPublicKey(generateSecretKey()), relays: ['wss://relay.example.com'], secret: null }, () => pool as never);
    const client = new NostrClient(memoryStorage(), new MockPublisher(), () => ['wss://r.example']);
    client.adopt(old as Signer, saved);
    client.approve();
    expect(pool.open).toBe(1);
    const next = { ...fakeSigner(), close: vi.fn(async () => {}) };
    client.adopt(next, { ...saved, userPubkey: getPublicKey(generateSecretKey()) });
    await flush();
    expect(pool.subs[0]!.closed).toBe(1);
    expect(pool.destroyed).toBe(1);
    expect(client.approved).toBe(false);
    expect(next.close).not.toHaveBeenCalled();
    // A pairing whose account key isn't one is never taken.
    expect(() => client.adopt(next, { ...saved, userPubkey: 'nsec1xyz' })).toThrow(/account key/);
  });

  it('unpairing is immediate; the status is cleared afterwards with the old signer, and nothing else is posted', async () => {
    const pub = new MockPublisher(), slow = slowSigner(), storage = memoryStorage();
    const client = new NostrClient(storage, pub, () => ['wss://r.example']);
    client.adopt(slow.signer, saved);
    client.approve();
    const waiting = client.publish(shareNote(shared, 1));
    const signNote = slow.sign;
    signNote(); // signed, but the answer arrives after unpairing
    const farewell = client.unpair(clearedStatus(5));
    expect(client.paired).toBe(false);
    expect(storage.saved).toMatchObject({ session: null });
    await expect(waiting).rejects.toThrow(/unpaired/);
    expect(pub.sent).toHaveLength(0);
    slow.sign();
    await farewell;
    expect(pub.sent.map((s) => [s.event.kind, s.event.content])).toEqual([[30315, '']]);
    expect(slow.close).toHaveBeenCalled();
  });

  it('unpairing works with the signer away, or with posting never approved', async () => {
    const pub = new MockPublisher();
    const signEvent = vi.fn(async () => { throw new Error('timeout'); });
    const signer: Signer = { getPublicKey: async () => userPubkey, signEvent };
    const client = new NostrClient(memoryStorage(), pub, () => ['wss://r.example']);
    client.adopt(signer, saved);
    await client.unpair(clearedStatus(5));
    expect(signEvent).not.toHaveBeenCalled();
    client.adopt(signer, saved);
    client.approve();
    await client.unpair(clearedStatus(5));
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(pub.sent).toHaveLength(0);
  });

  it('the bunker’s secret is not kept after connecting', async () => {
    const pointer = { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: 'hush' };
    const connect = vi.fn(async () => {});
    const fake = () => ({ bp: { ...pointer }, connect, getPublicKey: async () => userPubkey }) as unknown as BunkerSigner;
    const fromBunker = vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation(fake);
    const typed = await connectBunker(`bunker://${pointer.pubkey}?relay=wss%3A%2F%2Frelay.example.com&secret=hush`);
    expect(fromBunker.mock.calls[0]![1].secret).toBe('hush'); // needed to connect
    expect(connect).toHaveBeenCalled();
    expect(typed.saved.bunker).toEqual({ ...pointer, secret: null });
    expect((typed.signer as unknown as BunkerSigner).bp).toEqual({ ...pointer, secret: null });
    // Scanned: the secret was only ever ours to check; the signer never had it.
    const scanning = startPairing({ relays: pointer.relays, appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    deliver(phoneAnswer(scanning.uri));
    const scanned = await scanning.session;
    expect(fromBunker.mock.calls[1]![1].secret).toBeNull();
    expect(scanned.saved.bunker.secret).toBeNull();
    expect(JSON.stringify(scanned.saved)).not.toContain(codeParts(scanning.uri).secret);
    fromBunker.mockRestore();
  });

  it('a secret saved by an earlier version is removed, and the pairing still works', () => {
    const map = new Map([['sofa-podcasts:nostr', JSON.stringify({ session: { ...saved, bunker: { ...saved.bunker, secret: 'hush' } }, settings: { approvedAt: 5, shareStatus: true } })]]);
    const storage = localNostrStorage({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    expect(storage.load()).toEqual({ session: saved, settings: { approvedAt: 5, shareStatus: true }, others: [] });
    expect([...map.values()].join()).not.toContain('hush');
    expect(storage.load().session).toEqual(saved);
  });
});

describe('several accounts on one TV (account switching)', () => {
  /** An account: its key, a pairing for it (its own client key), and a signer that signs as it. */
  const account = (n: number) => {
    const sk = generateSecretKey(), pubkey = getPublicKey(sk);
    const session: SavedSession = { clientSecret: n.toString(16).padStart(2, '0').repeat(32), bunker: { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey: pubkey };
    const signer = (): Signer & { close: ReturnType<typeof vi.fn> } => ({ getPublicKey: async () => pubkey, signEvent: async (t) => finalizeEvent(t, sk), close: vi.fn(async () => {}) });
    return { sk, pubkey, session, signer };
  };
  const localStore = () => {
    const map = new Map<string, string>();
    const storage = localNostrStorage({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    return { map, storage, raw: () => JSON.parse(map.get('sofa-podcasts:nostr') ?? 'null') as Record<string, unknown> | null };
  };
  const TIMEOUT = 'nostr-tools/nip46: timeout after 45000ms waiting for "sign_event"';

  it('migration: one account saved by an earlier version is account 1, signed in, its settings as they were; nothing is written until something changes, and then in the same shape', () => {
    const a = account(1);
    const { map, storage, raw } = localStore();
    const before = JSON.stringify({ session: a.session, settings: { approvedAt: 7, shareStatus: true } });
    map.set('sofa-podcasts:nostr', before);
    const client = new NostrClient(storage, new MockPublisher(), () => []);
    expect(client.session).toEqual(a.session);
    expect(client.settings).toEqual({ approvedAt: 7, shareStatus: true });
    expect(client.others).toEqual([]);
    expect(client.accountCount).toBe(1);
    expect(map.get('sofa-podcasts:nostr')).toBe(before); // read, not rewritten
    client.setShareStatus(false);
    expect(raw()).toEqual({ session: a.session, settings: { approvedAt: 7, shareStatus: false } }); // no "accounts" while there is one
  });

  it('add, switch and sign out: each account keeps its own pairing and settings; the last used takes over when the signed-in one signs out', async () => {
    const [a, b, c] = [account(1), account(2), account(3)];
    const { storage, raw } = localStore();
    const pub = new MockPublisher();
    const client = new NostrClient(storage, pub, () => ['wss://r.example'], (s) => [a, b, c].find((x) => x.pubkey === s.userPubkey)!.signer());
    const signerA = a.signer();
    await client.adopt(signerA, a.session);
    client.approve();
    await client.adopt(b.signer(), b.session); // Add account: B signed in, A kept
    expect(client.session?.userPubkey).toBe(b.pubkey);
    expect(client.approved).toBe(false); // B hasn't allowed posting
    expect(client.others.map((o) => [o.session.userPubkey, o.settings.approvedAt !== null])).toEqual([[a.pubkey, true]]);
    expect(signerA.close).toHaveBeenCalled();
    await client.adopt(c.signer(), c.session);
    expect(client.others.map((o) => o.session.userPubkey)).toEqual([b.pubkey, a.pubkey]); // most recently used first
    // Switch to A: no phone, A's approval back, C kept.
    await client.switchTo(a.pubkey);
    expect(client.session).toEqual(a.session);
    expect(client.approved).toBe(true);
    expect(client.others.map((o) => o.session.userPubkey)).toEqual([c.pubkey, b.pubkey]);
    const { event } = await client.publish(shareNote(shared, 1)); // signed by A's own pairing, resumed
    expect(event.pubkey).toBe(a.pubkey);
    // Saved as one record, read back the same.
    expect((raw()!.accounts as unknown[]).length).toBe(2);
    const again = new NostrClient(storage, pub, () => []);
    expect([again.session?.userPubkey, ...again.others.map((o) => o.session.userPubkey)]).toEqual([a.pubkey, c.pubkey, b.pubkey]);
    // Sign out of B (not signed in): only B goes.
    client.forget(b.pubkey);
    expect([client.session?.userPubkey, ...client.others.map((o) => o.session.userPubkey)]).toEqual([a.pubkey, c.pubkey]);
    // Sign out of A (signed in): C, the most recently used, takes over; A's settings go with it.
    await client.unpair();
    expect(client.session?.userPubkey).toBe(c.pubkey);
    expect(client.others).toEqual([]);
    await client.unpair();
    expect(client.paired).toBe(false);
    expect(raw()).toEqual({ session: null, settings: { approvedAt: null, shareStatus: false } });
  });

  it('a switch clears the old account’s live status with its own signer, then lets that signer go; nothing waiting for it is posted by the next', async () => {
    const [a, b] = [account(1), account(2)];
    const pub = new MockPublisher();
    const client = new NostrClient(localStore().storage, pub, () => ['wss://r.example'], (s) => (s.userPubkey === a.pubkey ? a : b).signer());
    const signerA = a.signer();
    await client.adopt(b.signer(), b.session);
    await client.adopt(signerA, a.session);
    client.approve();
    await client.switchTo(b.pubkey, clearedStatus(5));
    expect(pub.sent.map((s) => [s.event.pubkey, s.event.kind, s.event.content])).toEqual([[a.pubkey, 30315, '']]);
    expect(signerA.close).toHaveBeenCalled();
    // B never allowed posting: nothing is sent for it.
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(/approved/);
  });

  it('at most four accounts: a fifth is refused and nothing changes; the same account again replaces its own pairing (keeping its settings)', async () => {
    const all = [1, 2, 3, 4, 5].map(account);
    const client = new NostrClient(localStore().storage, new MockPublisher(), () => []);
    for (const x of all.slice(0, 4)) await client.adopt(x.signer(), x.session);
    expect(client.accountCount).toBe(4);
    expect(client.canAdopt(all[4]!.pubkey)).toBe(false);
    const before = JSON.stringify([client.session, client.others]);
    expect(() => client.adopt(all[4]!.signer(), all[4]!.session)).toThrow(TooManyAccounts);
    expect(JSON.stringify([client.session, client.others])).toBe(before);
    // One already paired: taken, even with four.
    client.approve();
    const fresh = { ...all[3]!.session, clientSecret: 'ab'.repeat(32) };
    expect(client.canAdopt(all[3]!.pubkey)).toBe(true);
    await client.adopt(all[3]!.signer(), fresh);
    expect(client.session).toEqual(fresh);
    expect(client.approved).toBe(true);
    expect(client.accountCount).toBe(4);
    // Read back with more than four saved (another version, by hand): four at most.
    const { map, storage } = localStore();
    map.set('sofa-podcasts:nostr', JSON.stringify({ session: all[0]!.session, settings: {}, accounts: all.slice(1).map((x, i) => ({ session: x.session, settings: {}, usedAt: i })) }));
    expect(new NostrClient(storage, new MockPublisher(), () => []).accountCount).toBe(4);
  });

  it('the phone stops answering: the request times out, the account is marked “Phone not answering” and the person told to pair again; a signature clears it', async () => {
    const a = account(1);
    let away = true;
    const signer: Signer = { getPublicKey: async () => a.pubkey, signEvent: async (t) => { if (away) throw new Error(TIMEOUT); return finalizeEvent(t, a.sk); } };
    const { storage, raw } = localStore();
    const client = new NostrClient(storage, new MockPublisher(), () => ['wss://r.example'], () => signer);
    const marked = vi.fn();
    client.onMarked = marked;
    await client.adopt(signer, a.session);
    client.approve();
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(PHONE_NOT_ANSWERING);
    await expect(client.sign(shareNote(shared, 1))).rejects.toBeInstanceOf(PhoneNotAnswering);
    expect(client.settings.notAnswering).toBe(true);
    expect((raw()!.settings as NostrSettings).notAnswering).toBe(true); // every window sees it
    expect(marked).toHaveBeenCalledTimes(1);
    // Any other failure is not taken for it.
    const other = new NostrClient(localStore().storage, new MockPublisher(), () => ['wss://r.example'], () => ({ getPublicKey: async () => a.pubkey, signEvent: async () => { throw new Error('rejected'); } }));
    await other.adopt({ getPublicKey: async () => a.pubkey, signEvent: async () => { throw new Error('rejected'); } }, a.session);
    other.approve();
    await expect(other.publish(shareNote(shared, 1))).rejects.toThrow('rejected');
    expect(other.settings.notAnswering).toBeUndefined();
    // It answers again: the mark goes.
    away = false;
    await client.publish(shareNote(shared, 1));
    expect(client.settings.notAnswering).toBeUndefined();
    expect((raw()!.settings as NostrSettings).notAnswering).toBeUndefined();
    expect(marked).toHaveBeenCalledTimes(2);
  });

  it('Pair again: the same account back replaces its pairing, keeps its settings and clears the mark; another account coming back is added instead', async () => {
    const [a, b, c] = [account(1), account(2), account(3)];
    const signer: Signer = { getPublicKey: async () => a.pubkey, signEvent: async () => { throw new Error(TIMEOUT); } };
    const client = new NostrClient(localStore().storage, new MockPublisher(), () => ['wss://r.example'], () => signer);
    await client.adopt(b.signer(), b.session);
    await client.adopt(signer, a.session);
    client.approve();
    client.setShareStatus(true);
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow(PhoneNotAnswering);
    expect(client.settings.notAnswering).toBe(true);
    const repaired = { ...a.session, clientSecret: 'cd'.repeat(32) };
    await client.adopt(a.signer(), repaired);
    expect(client.session).toEqual(repaired);
    expect(client.settings).toEqual({ approvedAt: expect.any(Number), shareStatus: true });
    expect(client.accountCount).toBe(2);
    // Marked while not signed in, then paired again from the menu: it comes back signed in.
    await client.switchTo(b.pubkey);
    client.others = client.others.map((o) => ({ ...o, settings: { ...o.settings, notAnswering: true } }));
    await client.adopt(a.signer(), { ...a.session, clientSecret: 'ef'.repeat(32) });
    expect(client.session?.userPubkey).toBe(a.pubkey);
    expect(client.settings.notAnswering).toBeUndefined();
    expect(client.approved).toBe(true);
    // Another key answered the Pair again: a new account, signed in, A kept as it was.
    await client.adopt(c.signer(), c.session);
    expect(client.session?.userPubkey).toBe(c.pubkey);
    expect(client.approved).toBe(false);
    expect(client.others.map((o) => o.session.userPubkey)).toEqual([a.pubkey, b.pubkey]);
  });

  it('the mark goes only for a signature from that account, of what was asked: B signing, or a changed post, leaves A’s "Pair again"', async () => {
    const [a, b] = [account(1), account(2)];
    let as: 'timeout' | 'b' | 'changed' | 'a' = 'timeout';
    const signer: Signer = {
      getPublicKey: async () => a.pubkey,
      signEvent: async (t) => {
        if (as === 'timeout') throw new Error(TIMEOUT);
        if (as === 'b') return finalizeEvent(t, b.sk); // valid, but B's
        if (as === 'changed') return finalizeEvent({ ...t, content: `${t.content} (edited)` }, a.sk);
        return finalizeEvent(t, a.sk);
      },
    };
    const { storage, raw } = localStore();
    const client = new NostrClient(storage, new MockPublisher(), () => ['wss://r.example'], () => signer);
    await client.adopt(signer, a.session);
    client.approve();
    await expect(client.publish(shareNote(shared, 1))).rejects.toBeInstanceOf(PhoneNotAnswering);
    as = 'b';
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow('signed as someone else');
    expect(client.settings.notAnswering).toBe(true);
    expect((raw()!.settings as NostrSettings).notAnswering).toBe(true);
    as = 'changed';
    await expect(client.publish(shareNote(shared, 1))).rejects.toThrow('changed the post');
    expect(client.settings.notAnswering).toBe(true);
    as = 'a';
    await client.publish(shareNote(shared, 1));
    expect(client.settings.notAnswering).toBeUndefined();
  });

  it('two windows: B signed in elsewhere while marked A’s signature comes back; clearing A’s mark keeps B signed in, and A’s post isn’t sent', async () => {
    const [a, b] = [account(1), account(2)];
    let release!: () => void;
    const late = new Promise<void>((r) => { release = r; });
    const signerA: Signer = { getPublicKey: async () => a.pubkey, signEvent: async (t) => { await late; return finalizeEvent(t, a.sk); } };
    const { storage, raw } = localStore();
    const pub = new MockPublisher();
    const here = new NostrClient(storage, pub, () => ['wss://r.example'], () => signerA);
    const there = new NostrClient(storage, new MockPublisher(), () => [], (s) => (s.userPubkey === b.pubkey ? b.signer() : signerA));
    await here.adopt(b.signer(), b.session);
    await here.adopt(signerA, a.session); // A signed in, B kept
    here.approve();
    // A was marked earlier (its phone didn't answer), as saved.
    const marked = raw()!;
    storage.save(a.session, { ...(marked.settings as NostrSettings), notAnswering: true }, here.others);
    here.reload();
    expect(here.settings.notAnswering).toBe(true);
    const posting = here.publish(shareNote(shared, 1));
    await new Promise((r) => setTimeout(r, 0));
    there.reload();
    await there.switchTo(b.pubkey); // the other window: B, before this one hears of it
    release(); // A's phone answers now
    await expect(posting).rejects.toBeInstanceOf(NostrCancelled);
    expect(pub.sent).toHaveLength(0);
    const saved = raw()!;
    expect((saved.session as SavedSession).userPubkey).toBe(b.pubkey); // not written back to A
    const stillA = (saved.accounts as { session: SavedSession; settings: NostrSettings }[]).find((o) => o.session.userPubkey === a.pubkey)!;
    expect(stillA.settings.notAnswering).toBeUndefined(); // A's mark went, where A now is
    expect(here.session?.userPubkey).toBe(b.pubkey);
  });

  it('another window: what it saved is the truth (signed-in account and the others), read as a whole', async () => {
    const [a, b] = [account(1), account(2)];
    const { map, storage } = localStore();
    const here = new NostrClient(storage, new MockPublisher(), () => []);
    const there = new NostrClient(storage, new MockPublisher(), () => []);
    await there.adopt(a.signer(), a.session);
    await there.adopt(b.signer(), b.session);
    here.reload();
    expect([here.session?.userPubkey, ...here.others.map((o) => o.session.userPubkey)]).toEqual([b.pubkey, a.pubkey]);
    await there.switchTo(a.pubkey);
    here.reload();
    expect(here.session?.userPubkey).toBe(a.pubkey);
    // Never others with nobody signed in (written by hand): the last used one is signed in.
    map.set('sofa-podcasts:nostr', JSON.stringify({ session: null, settings: {}, accounts: [{ session: b.session, settings: { approvedAt: 3 }, usedAt: 9 }] }));
    here.reload();
    expect(here.session?.userPubkey).toBe(b.pubkey);
    expect(here.approved).toBe(true);
    expect(here.others).toEqual([]);
  });
});
