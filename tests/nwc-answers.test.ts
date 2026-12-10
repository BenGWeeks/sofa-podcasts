// @vitest-environment node
/**
 * The NWC client against a fake relay in memory (no network): how it reads a wallet's answers
 * (only codes that mean "not paid" are not paid; anything malformed or unproven is unknown; the
 * wallet's text never comes out), revocation right before publishing (on every relay tried), and
 * nothing sent on a socket before it opens.
 */
import { createHash, randomBytes } from 'node:crypto';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import { describe, expect, it } from 'vitest';
import { hexBytes, parseNwcUri } from '../server/payments/nwc-uri.ts';
import { isEventShape, NwcWallet, type SocketLike } from '../server/payments/nwc-wallet.ts';
import { PaymentError, STOPPED } from '../server/payments/wallet.ts';

// Made-up keys for these tests: never a real wallet.
const WALLET_KEY = hexBytes('55'.repeat(32));
const CLIENT_SECRET = '66'.repeat(32);
const conn = parseNwcUri(`nostr+walletconnect://${getPublicKey(WALLET_KEY)}?relay=wss://one.example.com&relay=wss://two.example.com&secret=${CLIENT_SECRET}`);
const PREIMAGE = randomBytes(32).toString('hex');
const HASH = createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest('hex');

type Reply = Record<string, unknown> | { tags: (id: string) => string[][]; body: Record<string, unknown> } | { relayRefuses: true } | { drop: true } | { failBeforeOpen: true } | { raw: (requestId: string) => unknown };

interface Relay { urls: string[]; published: number; sent: string[]; requests: { method: string; params: Record<string, unknown> }[] }

/** A relay and wallet in one: each relay answers the request as told (the last reply repeats). */
function fakeRelay(replies: Reply[], hooks: { beforeEose?: () => void; neverOpen?: boolean } = {}) {
  const relay: Relay = { urls: [], published: 0, sent: [], requests: [] };
  const factory = (url: string): SocketLike => {
    relay.urls.push(url);
    const reply = replies[Math.min(relay.urls.length - 1, replies.length - 1)]!;
    let open = false;
    const s: SocketLike = {
      onopen: null, onmessage: null, onerror: null, onclose: null,
      close: () => undefined,
      send(data: string) {
        if (!open) throw new Error('sent before the socket opened');
        relay.sent.push(data);
        const msg = JSON.parse(data) as [string, ...unknown[]];
        const push = (m: unknown[]) => queueMicrotask(() => s.onmessage?.({ data: JSON.stringify(m) }));
        if (msg[0] === 'REQ' && msg[1] === 'info') { hooks.beforeEose?.(); push(['EOSE', 'info']); }
        if (msg[0] !== 'EVENT') return;
        relay.published++;
        const request = msg[1] as { id: string; content: string };
        relay.requests.push(JSON.parse(nip04.decrypt(WALLET_KEY, getPublicKey(hexBytes(CLIENT_SECRET)), request.content)));
        if ('relayRefuses' in reply) return push(['OK', request.id, false, 'blocked']);
        if ('drop' in reply) return queueMicrotask(() => s.onclose?.({}));
        if ('raw' in reply) return push(['EVENT', 'answer', (reply.raw as (id: string) => unknown)(request.id)]);
        const tagged = 'tags' in reply && typeof reply.tags === 'function';
        const body = tagged ? (reply as { body: unknown }).body : reply;
        const tags = tagged ? (reply as { tags: (id: string) => string[][] }).tags(request.id) : [['e', request.id]];
        const content = nip04.encrypt(WALLET_KEY, getPublicKey(hexBytes(CLIENT_SECRET)), JSON.stringify(body));
        push(['EVENT', 'answer', finalizeEvent({ kind: 23195, created_at: 1, tags, content }, WALLET_KEY)]);
      },
    };
    if ('failBeforeOpen' in reply) queueMicrotask(() => s.onerror?.({}));
    else if (!hooks.neverOpen) queueMicrotask(() => { open = true; s.onopen?.({}); });
    return s;
  };
  return { relay, factory };
}

const pay = async (replies: Reply[], opts: { stillAllowed?: () => boolean; hooks?: Parameters<typeof fakeRelay>[1]; timeoutMs?: number } = {}) => {
  const { relay, factory } = fakeRelay(replies, opts.hooks);
  const wallet = new NwcWallet(conn, { socket: factory, timeoutMs: opts.timeoutMs ?? 2000 });
  const result = await wallet.payInvoice('lnbc1u1pfake', 100_000, HASH, { stillAllowed: opts.stillAllowed ?? (() => true) }).then((r) => r, (e: unknown) => e as PaymentError);
  return { result, relay };
};
const error = (code: string, message = '<b>your balance is 3 sats</b>') => ({ result_type: 'pay_invoice', error: { code, message } });

describe('wallet answers', () => {
  it('a code that means "not paid" is not paid, and keeps only the code', async () => {
    for (const code of ['INSUFFICIENT_BALANCE', 'QUOTA_EXCEEDED', 'RATE_LIMITED', 'RESTRICTED', 'UNAUTHORIZED', 'NOT_IMPLEMENTED']) {
      const { result } = await pay([error(code)]);
      expect(result).toBeInstanceOf(PaymentError);
      expect(result).toMatchObject({ stage: 'refused', code, definite: true });
      expect((result as PaymentError).message).not.toMatch(/balance is|<b>/);
    }
  });

  it('any other code (PAYMENT_FAILED, INTERNAL, OTHER, made up) is unknown: it may have paid', async () => {
    for (const code of ['PAYMENT_FAILED', 'INTERNAL', 'OTHER', 'SOMETHING_NEW']) {
      const { result } = await pay([error(code, 'route failed after HTLC was sent')]);
      expect(result).toMatchObject({ stage: 'unknown', definite: false });
      expect((result as PaymentError).code).toBeUndefined();
      expect((result as PaymentError).message).not.toMatch(/route|HTLC/);
    }
  });

  it('paid only with a preimage that hashes to the invoice’s payment hash', async () => {
    expect((await pay([{ result_type: 'pay_invoice', result: { preimage: PREIMAGE } }])).result).toEqual({ preimage: PREIMAGE });
  });

  it('a malformed answer is unknown, never paid and never "not paid"', async () => {
    for (const odd of [
      { result_type: 'pay_invoice', result: {} }, // "success" with no proof
      { result_type: 'pay_invoice', result: { preimage: randomBytes(32).toString('hex') } }, // proof of another payment
      { result_type: 'pay_invoice', result: { preimage: 'zz' } },
      { result_type: 'pay_invoice', result: 'paid' },
      { result_type: 'pay_keysend', result: { preimage: PREIMAGE } }, // for another method
      { result_type: 'pay_keysend', error: { code: 'INSUFFICIENT_BALANCE' } }, // an allowlisted code, for another method
      { error: { code: 'INSUFFICIENT_BALANCE' } }, // no result_type
      { result_type: 'pay_invoice', error: { code: 'INSUFFICIENT_BALANCE' }, result: { preimage: PREIMAGE } }, // both
      { result_type: 'pay_invoice', error: { message: 'no code' } },
      { result_type: 'pay_invoice' }, // neither
      [],
    ]) {
      const { result } = await pay([odd as Reply]);
      expect(result, JSON.stringify(odd)).toMatchObject({ stage: 'unknown', definite: false });
    }
  });

  it('a "not paid" code without its message (or with one that isn’t text) is unknown: nothing is given back', async () => {
    for (const err of [{ code: 'INSUFFICIENT_BALANCE' }, { code: 'INSUFFICIENT_BALANCE', message: 42 }, { code: 'INSUFFICIENT_BALANCE', message: null }]) {
      const { result } = await pay([{ result_type: 'pay_invoice', error: err }]);
      expect(result, JSON.stringify(err)).toMatchObject({ stage: 'unknown', definite: false });
    }
  });

  it('a malformed answer event is unknown, and nothing in it is read before its shape is checked (no crash)', async () => {
    const shapes: ((id: string) => unknown)[] = [
      () => null,
      () => 'event',
      (id) => ({ kind: 23195, pubkey: getPublicKey(WALLET_KEY), tags: 'e', content: '', id, sig: 'x', created_at: 1 }), // tags not a list
      (id) => ({ kind: 23195, pubkey: getPublicKey(WALLET_KEY), tags: [null, ['e', id]], content: '', id: 'a'.repeat(64), sig: 'b'.repeat(128), created_at: 1 }),
      (id) => ({ kind: 23195, pubkey: getPublicKey(WALLET_KEY), tags: [['e', id]], content: {}, id: 'a'.repeat(64), sig: 'b'.repeat(128), created_at: 1 }),
      (id) => ({ kind: '23195', pubkey: getPublicKey(WALLET_KEY), tags: [['e', id]], content: '', id: 'a'.repeat(64), sig: 'b'.repeat(128), created_at: 1 }),
    ];
    for (const raw of shapes) {
      const started = Date.now();
      const { result } = await pay([{ raw }], { timeoutMs: 5000 });
      expect(result, String(raw)).toMatchObject({ stage: 'unknown', definite: false });
      expect(Date.now() - started, String(raw)).toBeLessThan(1000); // said at once, not after waiting out the timeout
    }
  }, 40_000);

  it('the event shape check: fields of the right types and sizes, before any is read', () => {
    const good = { id: 'a'.repeat(64), pubkey: 'b'.repeat(64), sig: 'c'.repeat(128), kind: 23195, created_at: 1, content: 'x', tags: [['e', 'd'.repeat(64)]] };
    expect(isEventShape(good)).toBe(true);
    for (const bad of [
      null, [], 'x', { ...good, tags: 'e' }, { ...good, tags: [null] }, { ...good, tags: [['e', 5]] }, { ...good, kind: '23195' },
      { ...good, created_at: 1.5 }, { ...good, content: {} }, { ...good, id: 'zz' }, { ...good, pubkey: undefined }, { ...good, sig: 'c' },
      { ...good, tags: Array.from({ length: 101 }, () => ['p']) }, { ...good, content: 'x'.repeat(70_000) },
    ]) expect(isEventShape(bad), JSON.stringify(bad)?.slice(0, 60)).toBe(false);
  });

  it('"not paid" only from an answer with exactly one e tag, this request’s: otherwise unknown', async () => {
    const refusal = { result_type: 'pay_invoice', error: { code: 'INSUFFICIENT_BALANCE', message: 'no' } };
    expect((await pay([{ tags: (id) => [['e', id]], body: refusal }])).result).toMatchObject({ stage: 'refused', definite: true });
    for (const tags of [(id: string) => [['e', id], ['e', 'f'.repeat(64)]], (id: string) => [['e', 'f'.repeat(64)], ['e', id]], (id: string) => [['e', id], ['e', id]]]) {
      const { result } = await pay([{ tags, body: refusal }]);
      expect(result, String(tags)).toMatchObject({ stage: 'unknown', definite: false });
    }
    // Proof of payment is proof whatever else is tagged.
    expect((await pay([{ tags: (id) => [['e', id], ['e', 'f'.repeat(64)]], body: { result_type: 'pay_invoice', result: { preimage: PREIMAGE } } }])).result).toEqual({ preimage: PREIMAGE });
  });

  it('keysend: the preimage chosen here is sent, and only that preimage back is proof', async () => {
    const mine = randomBytes(32).toString('hex');
    for (const [back, ok] of [[mine, true], [randomBytes(32).toString('hex'), false]] as const) {
      const { relay, factory } = fakeRelay([{ result_type: 'pay_keysend', result: { preimage: back } }]);
      const wallet = new NwcWallet(conn, { socket: factory, timeoutMs: 2000 });
      const result = await wallet.payKeysend({ amountMsats: 1000, pubkey: `02${'a'.repeat(64)}`, tlvRecords: [], preimage: mine }, { stillAllowed: () => true }).catch((e: unknown) => e);
      if (ok) expect(result).toEqual({ preimage: mine }); else expect(result).toMatchObject({ stage: 'unknown' });
      expect(relay.published).toBe(1);
      expect(relay.requests[0]).toMatchObject({ method: 'pay_keysend', params: { preimage: mine } }); // the wallet sends it with the payment
    }
  });

  it('a relay that refuses the request, or drops after it was sent, is unknown', async () => {
    expect((await pay([{ relayRefuses: true }])).result).toMatchObject({ stage: 'unknown' });
    expect((await pay([{ drop: true }])).result).toMatchObject({ stage: 'unknown' });
  });
});

describe('revocation reaches the relay', () => {
  it('switched off while connecting: the request is never published', async () => {
    let allowed = true;
    const { result, relay } = await pay([{ result_type: 'pay_invoice', result: { preimage: PREIMAGE } }], { stillAllowed: () => allowed, hooks: { beforeEose: () => { allowed = false; } } });
    expect(relay.published).toBe(0);
    expect(result).toMatchObject({ stage: 'not-sent', code: STOPPED, definite: true });
  });

  it('switched off while the first relay failed: the next relay is never tried', async () => {
    let allowed = true;
    const { relay, factory } = fakeRelay([{ failBeforeOpen: true }, { result_type: 'pay_invoice', result: { preimage: PREIMAGE } }]);
    const wallet = new NwcWallet(conn, { socket: (url) => { const s = factory(url); allowed = false; return s; }, timeoutMs: 2000 });
    const result = await wallet.payInvoice('lnbc1u1pfake', 100_000, HASH, { stillAllowed: () => allowed }).catch((e: unknown) => e);
    expect(relay.urls).toEqual(['wss://one.example.com/']);
    expect(relay.published).toBe(0);
    expect(result).toMatchObject({ stage: 'not-sent', code: STOPPED });
  });

  it('still allowed: fails over to the next relay when the first can’t be reached', async () => {
    const { result, relay } = await pay([{ failBeforeOpen: true }, { result_type: 'pay_invoice', result: { preimage: PREIMAGE } }]);
    expect(relay.urls).toHaveLength(2);
    expect(result).toEqual({ preimage: PREIMAGE });
  });
});

describe('a relay that is slow to open', () => {
  it('nothing is sent before the socket opens (the info fallback waits for it)', async () => {
    const { result, relay } = await pay([{ result_type: 'pay_invoice', result: { preimage: PREIMAGE } }], { hooks: { neverOpen: true }, timeoutMs: 3500 });
    expect(relay.sent).toEqual([]);
    expect(result).toMatchObject({ stage: 'not-sent' });
  }, 15_000);
});
