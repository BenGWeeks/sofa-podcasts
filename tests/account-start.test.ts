// The signed-in account as the app starts: which relays its profile is asked of (only the server's
// configured ones, once they have loaded), and another window's change while it starts. A pretend
// relay reader and a pretend server: nothing here reaches a relay or a signer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from 'nostr-tools/pure';
import { NostrClient, type NostrSettings, type NostrStorage } from '../src/lib/nostr/client.ts';
import { MockPublisher } from '../src/lib/nostr/publisher.ts';
import type { RelayReader } from '../src/lib/nostr/comments.ts';
import type { SavedSession, Signer } from '../src/lib/nostr/signer.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

const sk = generateSecretKey(), ME = getPublicKey(sk);
/** A phone that signs when told to. */
function phone() {
  let sign = () => {};
  const signer = { getPublicKey: async () => ME, signEvent: (t: EventTemplate) => new Promise((r) => { sign = () => r(finalizeEvent(t, sk)); }), close: async () => {} } as unknown as Signer;
  return { signer, sign: () => sign() };
}
const NOSTR_KEY = 'sofa-podcasts:nostr';
const session = (secret = 'c'): SavedSession => ({ clientSecret: secret.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://signer.example'], secret: null }, userPubkey: ME });
const paired = (s: SavedSession | null = session(), approvedAt: number | null = null) => JSON.stringify({ session: s, settings: { approvedAt, shareStatus: false } });

/** The server's answer to /api/config: its relays, or it is down; `wait` holds it back. */
let config: { relays: string[] } | 'down';
let wait: Promise<void> | null;
const json = (v: unknown) => new Response(JSON.stringify(v));
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  wait = null;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.startsWith('/api/config')) {
      if (wait) await wait;
      if (config === 'down') throw new TypeError('Failed to fetch');
      return json({ discovery: 'itunes', sources: { apple: true, lightning: true }, nostrRelays: config.relays, dictation: false, version: 't' });
    }
    return new Response('{}', { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function startApp() {
  const { app } = await import('../src/lib/app.svelte.ts');
  const relays: string[][] = [];
  const reader: RelayReader = { query: async (r) => { relays.push(r); return { events: [], complete: true }; } };
  app.accountReader = reader;
  return { app, relays, started: app.start() };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the profile is asked of the configured relays only', () => {
  it('once the config has loaded: its relays, none of the built-in ones', async () => {
    localStorage.setItem(NOSTR_KEY, paired());
    config = { relays: ['wss://private.example'] };
    const { relays, started } = await startApp();
    await started; await settle();
    expect(relays).toEqual([['wss://private.example']]);
  });

  it('none configured: not asked at all', async () => {
    localStorage.setItem(NOSTR_KEY, paired());
    config = { relays: [] };
    const { relays, started } = await startApp();
    await started; await settle();
    expect(relays).toEqual([]);
  });

  it('the server down at start: not asked (never the built-in relays), until its config loads', async () => {
    localStorage.setItem(NOSTR_KEY, paired());
    config = 'down';
    const { app, relays, started } = await startApp();
    await started; await settle();
    expect(relays).toEqual([]);
    config = { relays: ['wss://private.example'] };
    await app.loadConfig();
    await settle();
    expect(relays).toEqual([['wss://private.example']]);
  });
});

describe('another window while the app starts', () => {
  it('signed out there while the config is awaited: signed out here', async () => {
    localStorage.setItem(NOSTR_KEY, paired());
    config = { relays: [] };
    let go = () => {};
    wait = new Promise((r) => { go = r; });
    const { app, started } = await startApp();
    expect(app.nostrPaired).toBe(true);
    localStorage.setItem(NOSTR_KEY, paired(null));
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: paired(null) }));
    expect(app.nostrPaired).toBe(false);
    go();
    await started;
    expect(app.nostrPaired).toBe(false);
  });

  it('signed out there before it listened (between loading and starting): taken in at start', async () => {
    localStorage.setItem(NOSTR_KEY, paired());
    config = { relays: [] };
    const { app } = await import('../src/lib/app.svelte.ts');
    expect(app.nostrPaired).toBe(true);
    localStorage.setItem(NOSTR_KEY, paired(null)); // no event reaches this window
    await app.start();
    expect(app.nostrPaired).toBe(false);
  });
});

describe('the same pairing saved again by another window', () => {
  function memory(initial: string): NostrStorage & { raw: string } {
    const kept = { raw: initial } as NostrStorage & { raw: string };
    kept.load = () => { const v = JSON.parse(kept.raw) as { session: SavedSession | null; settings: NostrSettings }; return v; };
    kept.save = (s, settings) => { kept.raw = JSON.stringify({ session: s, settings }); };
    return kept;
  }

  it('keeps its session, so a post waiting for the phone still goes', async () => {
    const storage = memory(paired(session(), 1));
    const { signer, sign } = phone();
    const publisher = new MockPublisher();
    const client = new NostrClient(storage, publisher, () => ['wss://r.example'], () => signer);
    const before = client.session;
    const posting = client.publish({ kind: 1, created_at: 1, tags: [], content: 'Listening' });
    // Another window allows status sharing: the same pairing, saved again.
    storage.raw = JSON.stringify({ session: session(), settings: { approvedAt: 1, shareStatus: true } });
    client.reload();
    expect(client.session).toBe(before);
    expect(client.settings.shareStatus).toBe(true);
    sign();
    await expect(posting).resolves.toMatchObject({ result: { ok: ['wss://r.example'] } });
    expect(publisher.sent).toHaveLength(1);
  });

  it('another pairing does stop it', async () => {
    const storage = memory(paired(session(), 1));
    const { signer, sign } = phone();
    const client = new NostrClient(storage, new MockPublisher(), () => ['wss://r.example'], () => signer);
    const posting = client.publish({ kind: 1, created_at: 1, tags: [], content: 'Listening' });
    storage.raw = paired(session('d'), 1);
    client.reload();
    sign();
    await expect(posting).rejects.toThrow(/unpaired/);
  });
});
