// Pairing with a phone signer by QR code: one attempt, its own pool, the first valid answer only,
// cancel and timeout close everything, and success keeps its signer. Fake pools and sockets only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimplePool } from 'nostr-tools/pool';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { AUTO_STATUS, ZAPS } from '../shared/features.ts';
import { PairingCancelled, PairingUnreachable, PERMISSIONS, approvalPage, pairingAsks, startPairing } from '../src/lib/nostr/signer.ts';
import { FakePool, codeParts, deliver, fakePool, phoneAnswer } from './pairing-fakes.ts';

const RELAYS = ['wss://a.example', 'wss://b.example', 'wss://c.example'];
const USER = 'a'.repeat(64);

/** A phone on fake relays: answers get_public_key with `user` (whatever it is). */
function phoneRelays(phone: Uint8Array, user: unknown = USER, approveAt?: string) {
  const sockets: FakeRelaySocket[] = [];
  /** With `approveAt`: the account key is sent only once this is called (approved on the page). */
  let approved = () => {};
  class FakeRelaySocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 0;
    url: string;
    reqs = new Map<string, unknown>();
    closedSubs: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((m: { data: string }) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 1);
    }
    send(data: string) {
      const msg = JSON.parse(data) as unknown[];
      if (msg[0] === 'REQ') this.reqs.set(msg[1] as string, msg[2]);
      if (msg[0] === 'CLOSE') { this.reqs.delete(msg[1] as string); this.closedSubs.push(msg[1] as string); }
      if (msg[0] === 'EVENT') {
        const e = msg[1] as Event;
        this.reply(['OK', e.id, true, '']);
        const client = e.pubkey;
        const ask = JSON.parse(decrypt(e.content, getConversationKey(phone, client))) as { id: string; method: string };
        const say = (body: object) => {
          const answer = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', client]], content: encrypt(JSON.stringify({ id: ask.id, ...body }), getConversationKey(phone, client)) }, phone);
          for (const sub of this.reqs.keys()) this.reply(['EVENT', sub, answer]);
        };
        if (approveAt && ask.method === 'get_public_key') { say({ result: 'auth_url', error: approveAt }); approved = () => say({ result: user }); return; }
        say({ result: ask.method === 'get_public_key' ? user : 'ack' });
      }
    }
    reply(msg: unknown[]) { setTimeout(() => this.onmessage?.({ data: JSON.stringify(msg) }), 1); }
    close() { this.readyState = 3; setTimeout(() => this.onclose?.({ code: 1000 }), 0); }
  }
  const pool = () => new SimplePool({ websocketImplementation: FakeRelaySocket } as never);
  return { sockets, pool, approve: () => approved() };
}

afterEach(() => { vi.useRealTimers(); FakePool.made = []; });

describe('pairing by QR code', () => {
  it('two valid answers: only the first pairs; the second (even with the secret) is ignored', async () => {
    const first = generateSecretKey(), second = generateSecretKey();
    const signerPools: FakePool[] = [];
    const pairing = startPairing({ relays: RELAYS, appName: 'x', discoveryPool: fakePool, signerPool: () => { const p = new FakePool(); signerPools.push(p); return p as never; } });
    deliver(phoneAnswer(pairing.uri, first));
    const discovery = FakePool.made[0]!;
    expect(discovery.destroyed).toBe(1); // at once, before anything else
    expect(() => deliver(phoneAnswer(pairing.uri, second))).toThrow(/No pairing subscription/);
    // Even if the relay still hands it over: claimed already.
    discovery.subs[0]!.params.onevent!(phoneAnswer(pairing.uri, second));
    expect(signerPools).toHaveLength(1);
    expect(signerPools[0]!.subs[0]!.filter.authors).toEqual([getPublicKey(first)]); // pinned from the start
    pairing.cancel();
  });

  it('answers that are not ours are ignored: wrong secret, unsigned, to someone else', () => {
    const pairing = startPairing({ relays: RELAYS, appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    const wrong = phoneAnswer(pairing.uri, generateSecretKey(), 'guess');
    const forged = { ...phoneAnswer(pairing.uri), sig: 'f'.repeat(128) };
    const elsewhere = phoneAnswer(`nostrconnect://${getPublicKey(generateSecretKey())}?secret=${codeParts(pairing.uri).secret}`);
    for (const e of [wrong, forged, elsewhere]) deliver(e);
    expect(FakePool.made).toHaveLength(1);
    expect(FakePool.made[0]!.destroyed).toBe(0);
    pairing.cancel();
  });

  for (const how of ['cancel', 'timeout'] as const) {
    it(`${how}: settles at once, every relay closed; trying again doesn't pile up`, async () => {
      vi.useFakeTimers();
      for (let attempt = 0; attempt < 3; attempt++) {
        const pairing = startPairing({ relays: RELAYS, appName: 'x', timeoutMs: 1000, discoveryPool: fakePool, signerPool: fakePool });
        const pool = FakePool.made.at(-1)!;
        expect(pool.open).toBe(3);
        let ended: unknown = null;
        pairing.session.catch((e) => { ended = e; });
        if (how === 'cancel') pairing.cancel(); else vi.advanceTimersByTime(1000);
        await Promise.resolve(); await Promise.resolve();
        expect(ended).toBeInstanceOf(PairingCancelled);
        expect(pool.subs[0]!.closed).toBe(1);
        expect(pool.destroyed).toBe(1);
      }
      expect(FakePool.made.reduce((n, p) => n + p.open, 0)).toBe(0);
    });
  }

  it('success: the signer keeps its subscription (20 s and more on the clock); cancel afterwards does nothing', async () => {
    vi.useFakeTimers();
    const phone = generateSecretKey();
    const relays = phoneRelays(phone);
    const pairing = startPairing({ relays: [RELAYS[0]!], appName: 'x', discoveryPool: fakePool, signerPool: relays.pool });
    deliver(phoneAnswer(pairing.uri, phone));
    let done: Awaited<typeof pairing.session> | null = null;
    void pairing.session.then((d) => { done = d; });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).not.toBeNull();
    expect(done!.saved.userPubkey).toBe(USER);
    expect(done!.saved.bunker).toEqual({ pubkey: getPublicKey(phone), relays: [RELAYS[0]], secret: null });
    pairing.cancel();
    await vi.advanceTimersByTimeAsync(25_000);
    const socket = relays.sockets[0]!;
    expect(socket.readyState).toBe(1);
    expect(socket.reqs.size).toBe(1); // the signer's subscription, still open
    expect(socket.closedSubs).toEqual([]);
    await done!.signer.close?.();
  });

  it('an answer to get_public_key that is not an account key: nothing is paired, the signer closed', async () => {
    vi.useFakeTimers();
    for (const bad of ['nsec1' + 'q'.repeat(58), 'A'.repeat(64), 42, 'a'.repeat(63)]) {
      const phone = generateSecretKey();
      const relays = phoneRelays(phone, bad);
      const pairing = startPairing({ relays: [RELAYS[0]!], appName: 'x', discoveryPool: fakePool, signerPool: relays.pool });
      deliver(phoneAnswer(pairing.uri, phone));
      let ended: unknown = null;
      pairing.session.catch((e) => { ended = e; });
      await vi.advanceTimersByTimeAsync(100);
      expect((ended as Error)?.message, String(bad)).toMatch(/not an account key/);
      expect(relays.sockets[0]!.reqs.size).toBe(0);
    }
  });

  it('every relay closed with no answer: it ends at once (so Try again shows), and closes what is left', async () => {
    const pairing = startPairing({ relays: RELAYS, appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    let ended: unknown = null;
    pairing.session.catch((e) => { ended = e; });
    const pool = FakePool.made[0]!;
    pool.subs[0]!.params.onclose!(RELAYS.map((url) => ({ url, reason: 'connection failed' })));
    await Promise.resolve(); await Promise.resolve();
    expect(ended).toBeInstanceOf(PairingUnreachable);
    expect(pool.destroyed).toBe(1);
    pairing.cancel(); // nothing more to do
    expect(pool.destroyed).toBe(1);
  });

  it('a signer that asks for approval on its page (nsec.app): its address is told, and pairing goes on once approved', async () => {
    vi.useFakeTimers();
    const phone = generateSecretKey();
    const page = 'https://nsec.app/approve?token=abc';
    const relays = phoneRelays(phone, USER, page);
    const told: string[] = [];
    const pairing = startPairing({ relays: [RELAYS[0]!], appName: 'x', discoveryPool: fakePool, signerPool: relays.pool, onAuth: (url) => told.push(url) });
    deliver(phoneAnswer(pairing.uri, phone));
    let done: Awaited<typeof pairing.session> | null = null;
    void pairing.session.then((d) => { done = d; });
    await vi.advanceTimersByTimeAsync(100);
    expect(told).toEqual([page]);
    expect(done).toBeNull();
    relays.approve();
    await vi.advanceTimersByTimeAsync(100);
    expect(done!.saved.userPubkey).toBe(USER);
    await done!.signer.close?.();
  });

  it('an approval page is shown only if it is https (no credentials)', () => {
    expect(approvalPage('https://nsec.app/approve?x=1')).toBe('https://nsec.app/approve?x=1');
    for (const bad of ['http://nsec.app/a', 'javascript:alert(1)', 'https://u:p@nsec.app/a', 'data:text/html,x', `https://nsec.app/${'a'.repeat(2100)}`, 7]) expect(approvalPage(bad), String(bad)).toBe('');
  });

  it('the pairing screen names exactly what is asked for: notes, statuses with Now listening, zap requests with zaps', () => {
    expect(pairingAsks(false, false)).toBe('Sofa Podcasts asks only to sign notes. Your private key never leaves your phone.');
    expect(pairingAsks(true, false)).toBe('Sofa Podcasts asks only to sign notes and “now listening” statuses. Your private key never leaves your phone.');
    expect(pairingAsks(false, true)).toBe('Sofa Podcasts asks only to sign notes and zap requests. Your private key never leaves your phone.');
    expect(pairingAsks(true, true)).toBe('Sofa Podcasts asks only to sign notes, “now listening” statuses and zap requests. Your private key never leaves your phone.');
    expect(pairingAsks()).toBe(pairingAsks(AUTO_STATUS, ZAPS)); // this build
    expect(PERMISSIONS.includes('sign_event:9734')).toBe(ZAPS);
    expect(PERMISSIONS.includes('sign_event:30315')).toBe(AUTO_STATUS);
  });

  it('no relay to listen on (none set, or all filtered out): it ends at once, before anything is asked', async () => {
    const pairing = startPairing({ relays: [], appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    await expect(pairing.session).rejects.toBeInstanceOf(PairingUnreachable);
    expect(FakePool.made).toHaveLength(0);
    pairing.cancel(); // harmless
  });

  it('asks only for what this build uses: no status permission while Now listening is locked off', () => {
    const expected = ['get_public_key', 'sign_event:1', ...(ZAPS ? ['sign_event:9734'] : [])];
    expect(PERMISSIONS).toEqual(expected);
    const pairing = startPairing({ relays: RELAYS, appName: 'x', discoveryPool: fakePool, signerPool: fakePool });
    expect(new URL(pairing.uri).searchParams.get('perms')).toBe(expected.join(','));
    pairing.cancel();
  });
});
