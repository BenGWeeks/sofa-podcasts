// The signed-in key never reaches a relay that isn't configured (fallbacks, Fountain's): checked
// as each REQ is sent, on fake sockets. No relay is reached.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyGuard, relayKey, storedUserPubkey, storedUserPubkeys } from '../src/lib/nostr/key-guard.ts';
import { SocketReader } from '../src/lib/nostr/comments.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { app } = await import('../src/lib/app.svelte.ts');
const { NOSTR_KEY } = await import('../src/lib/nostr/index.ts');
const { ownKeyGuard } = await import('../src/ui/key-guard.ts');

const B = 'b'.repeat(64), C = 'c'.repeat(64);
const FALLBACKS = ['wss://relay.damus.io', 'wss://nos.lol'];

/** Sockets that open a moment later and keep what is sent on them. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((m: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
    setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 5);
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
}
const sentAnywhere = () => FakeSocket.all.flatMap((s) => s.sent.filter((m) => m.startsWith('["REQ"')));

beforeEach(async () => {
  FakeSocket.all = [];
  localStorage.clear();
  if (app.nostrPaired) app.unpairNostr();
  localStorage.clear();
});

describe('keyGuard', () => {
  const guard = keyGuard({ configured: () => ['wss://mine.example.com/'], keys: () => [B, null] });
  it('configured relays: as asked', () => {
    expect(guard('wss://MINE.example.com', [{ kinds: [0], authors: [B] }])).toEqual([{ kinds: [0], authors: [B] }]);
  });
  it('any other: the key taken out of authors; a filter left with none goes; nothing left, nothing sent', () => {
    expect(guard('wss://nos.lol', [{ kinds: [0], authors: [B, C] }, { kinds: [1], '#k': ['x'] }])).toEqual([{ kinds: [0], authors: [C] }, { kinds: [1], '#k': ['x'] }]);
    expect(guard('wss://nos.lol', [{ kinds: [0], authors: [B.toUpperCase()] }])).toBeNull();
  });
  it('relay endpoints compare exactly: scheme and host case, a default port, no path as "/"; nothing else', () => {
    expect(relayKey('WSS://Relay.Example.com')).toBe(relayKey('wss://relay.example.com/'));
    expect(relayKey('wss://relay.example.com:443/')).toBe(relayKey('wss://relay.example.com/'));
    expect(relayKey('ws://relay.example.com:80')).toBe(relayKey('ws://relay.example.com/'));
    expect(relayKey('wss://nos.lol//')).not.toBe(relayKey('wss://nos.lol/'));
    expect(relayKey('wss://relay.example.com/Path')).not.toBe(relayKey('wss://relay.example.com/path'));
    expect(relayKey('wss://relay.example.com/?A=1')).not.toBe(relayKey('wss://relay.example.com/?a=1'));
    expect(relayKey('wss://relay.example.com:4443/')).not.toBe(relayKey('wss://relay.example.com/'));
    // Configured as wss://nos.lol//: the root endpoint is still another relay, and guarded.
    const g = keyGuard({ configured: () => ['wss://nos.lol//'], keys: () => [B] });
    expect(g('wss://nos.lol/', [{ kinds: [0], authors: [B, C] }])).toEqual([{ kinds: [0], authors: [C] }]);
    expect(g('wss://nos.lol', [{ kinds: [0], authors: [B] }])).toBeNull();
    expect(g('wss://NOS.lol//', [{ kinds: [0], authors: [B] }])).toEqual([{ kinds: [0], authors: [B] }]);
  });

  it('the stored key is read as saved', () => {
    expect(storedUserPubkey({ getItem: () => JSON.stringify({ session: { userPubkey: B } }) }, 'k')).toBe(B);
    expect(storedUserPubkey({ getItem: () => 'not json' }, 'k')).toBeNull();
  });

  it('every account paired is read as saved: the signed-in one and the others', () => {
    expect(storedUserPubkeys({ getItem: () => JSON.stringify({ session: { userPubkey: B }, accounts: [{ session: { userPubkey: C } }, {}, { session: { userPubkey: 5 } }] }) }, 'k')).toEqual([B, C]);
    expect(storedUserPubkeys({ getItem: () => JSON.stringify({ session: null }) }, 'k')).toEqual([]);
    expect(storedUserPubkeys({ getItem: () => 'not json' }, 'k')).toEqual([]);
  });
});

describe('the app’s readers', () => {
  const reader = () => new SocketReader(FakeSocket as unknown as typeof WebSocket, ownKeyGuard);

  it('B paired but not signed in (another account), saved by another window: no socket sees B’s key either', async () => {
    localStorage.setItem(NOSTR_KEY, JSON.stringify({ session: { userPubkey: C }, accounts: [{ session: { userPubkey: B } }] }));
    expect(ownKeyGuard('wss://elsewhere.example', [{ kinds: [0], authors: [B, C, 'd'.repeat(64)] }])).toEqual([{ kinds: [0], authors: ['d'.repeat(64)] }]);
    localStorage.removeItem(NOSTR_KEY);
  });

  it('B saved by another window, its storage event not come: no socket sees B’s key', async () => {
    localStorage.setItem(NOSTR_KEY, JSON.stringify({ session: { userPubkey: B } }));
    await reader().query(FALLBACKS, [{ kinds: [0], authors: [B, C], limit: 4 }], { maxWaitMs: 30 });
    expect(sentAnywhere()).toHaveLength(2);
    for (const m of sentAnywhere()) { expect(m).toContain(C); expect(m).not.toContain(B); }
    // Only B to ask about: no socket at all.
    FakeSocket.all = [];
    await reader().query(FALLBACKS, [{ kinds: [0], authors: [B] }], { maxWaitMs: 30 }).catch(() => undefined);
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('B signs in after the filter is built, before the sockets open: no socket sees B’s key', async () => {
    const asking = reader().query(FALLBACKS, [{ kinds: [0], authors: [B, C], limit: 4 }], { maxWaitMs: 30 });
    expect(FakeSocket.all).toHaveLength(2); // built, connecting, nothing sent yet
    app.nostr.adopt({ getPublicKey: async () => B, signEvent: vi.fn() } as never, { clientSecret: 'f'.repeat(64), bunker: { pubkey: 'e'.repeat(64), relays: [], secret: null }, userPubkey: B });
    app.nostrChanged();
    localStorage.clear(); // as this window knows it, not as saved: still counted
    await asking;
    expect(sentAnywhere()).toHaveLength(2);
    for (const m of sentAnywhere()) { expect(m).toContain(C); expect(m).not.toContain(B); }
  });

  it('B kept out of the question while signed in: not remembered as having no profile; asked about after signing out', async () => {
    const { addAuthors } = await import('../src/lib/nostr/comments.ts');
    // Relays that answer at once: nothing more (EOSE).
    class Answering extends FakeSocket {
      override send(data: string) { super.send(data); const sub = (JSON.parse(data) as string[])[1]; setTimeout(() => this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) } as MessageEvent), 1); }
    }
    const r = new SocketReader(Answering as unknown as typeof WebSocket, ownKeyGuard);
    const profiles = new Map();
    localStorage.setItem(NOSTR_KEY, JSON.stringify({ session: { userPubkey: B } })); // B signed in (saved)
    const people = () => [{ pubkey: B, author: { name: 'b', picture: '' } }, { pubkey: C, author: { name: 'c', picture: '' } }];
    await addAuthors(people(), { relays: FALLBACKS, reader: r, profiles, maxWaitMs: 50, now: Math.floor(Date.now() / 1000) });
    expect(sentAnywhere().every((m) => !m.includes(B))).toBe(true);
    expect(profiles.has(C)).toBe(true); // asked, and has none
    expect(profiles.has(B)).toBe(false); // never asked: not taken as having none
    localStorage.clear(); // B signs out
    FakeSocket.all = [];
    await addAuthors([{ pubkey: B, author: { name: 'b', picture: '' } }], { relays: FALLBACKS, reader: r, profiles, maxWaitMs: 50, now: Math.floor(Date.now() / 1000) });
    expect(sentAnywhere().length).toBeGreaterThan(0);
    for (const m of sentAnywhere()) expect(m).toContain(B);
  });

  it('B’s profile from a relay that closes before EOSE, the other asked only about C: shown, not kept; asked about after signing out', async () => {
    const { addAuthors } = await import('../src/lib/nostr/comments.ts');
    const { finalizeEvent, generateSecretKey, getPublicKey } = await import('nostr-tools/pure');
    const bKey = generateSecretKey(), B2 = getPublicKey(bKey);
    const profileOfB = finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000) - 60, tags: [], content: JSON.stringify({ name: 'Bee' }) }, bKey);
    // The configured relay (asked about B and C) sends B's profile, then closes without EOSE; the
    // fallback (asked about C only) finishes.
    class Mixed extends FakeSocket {
      override send(data: string) {
        super.send(data);
        const sub = (JSON.parse(data) as string[])[1];
        setTimeout(() => {
          if (this.url === 'wss://mine.example.com') { this.onmessage?.({ data: JSON.stringify(['EVENT', sub, profileOfB]) } as MessageEvent); this.onclose?.(); }
          else this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) } as MessageEvent);
        }, 1);
      }
    }
    let signedIn = true;
    const guard = keyGuard({ configured: () => ['wss://mine.example.com'], keys: () => [signedIn ? B2 : null] });
    const r = new SocketReader(Mixed as unknown as typeof WebSocket, guard);
    const profiles = new Map();
    const people = [{ pubkey: B2, author: { name: 'b', picture: '' } }, { pubkey: C, author: { name: 'c', picture: '' } }];
    await addAuthors(people, { relays: ['wss://mine.example.com', 'wss://nos.lol'], reader: r, profiles, maxWaitMs: 2000, now: Math.floor(Date.now() / 1000) });
    expect(people[0]!.author.name).toBe('Bee'); // shown this time
    expect(profiles.has(B2)).toBe(false); // not kept: no relay asked about B finished
    expect(profiles.has(C)).toBe(true);
    signedIn = false;
    FakeSocket.all = [];
    await addAuthors([{ pubkey: B2, author: { name: 'b', picture: '' } }], { relays: ['wss://nos.lol'], reader: r, profiles, maxWaitMs: 2000, now: Math.floor(Date.now() / 1000) });
    expect(sentAnywhere().some((m) => m.includes(B2))).toBe(true);
  });

  it('B alone, signing in before the sockets open: nothing is sent', async () => {
    const asking = reader().query(FALLBACKS, [{ kinds: [0], authors: [B] }], { maxWaitMs: 30 });
    app.nostr.adopt({ getPublicKey: async () => B, signEvent: vi.fn() } as never, { clientSecret: 'f'.repeat(64), bunker: { pubkey: 'e'.repeat(64), relays: [], secret: null }, userPubkey: B });
    app.nostrChanged();
    await asking;
    expect(sentAnywhere()).toEqual([]);
  });
});
