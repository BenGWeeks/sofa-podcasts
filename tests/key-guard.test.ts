// The signed-in key never reaches a relay that isn't configured (fallbacks, Fountain's): checked
// as each REQ is sent, on fake sockets. No relay is reached.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyGuard, relayKey, storedUserPubkey } from '../src/lib/nostr/key-guard.ts';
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
  it('relay addresses compare as addresses; the stored key is read as saved', () => {
    expect(relayKey('WSS://Relay.Example.com/')).toBe(relayKey('wss://relay.example.com'));
    expect(storedUserPubkey({ getItem: () => JSON.stringify({ session: { userPubkey: B } }) }, 'k')).toBe(B);
    expect(storedUserPubkey({ getItem: () => 'not json' }, 'k')).toBeNull();
  });
});

describe('the app’s readers', () => {
  const reader = () => new SocketReader(FakeSocket as unknown as typeof WebSocket, ownKeyGuard);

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

  it('B alone, signing in before the sockets open: nothing is sent', async () => {
    const asking = reader().query(FALLBACKS, [{ kinds: [0], authors: [B] }], { maxWaitMs: 30 });
    app.nostr.adopt({ getPublicKey: async () => B, signEvent: vi.fn() } as never, { clientSecret: 'f'.repeat(64), bunker: { pubkey: 'e'.repeat(64), relays: [], secret: null }, userPubkey: B });
    app.nostrChanged();
    await asking;
    expect(sentAnywhere()).toEqual([]);
  });
});
