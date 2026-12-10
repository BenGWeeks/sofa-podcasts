// @vitest-environment node
// NIP-57 zaps for QR boosts (ZAPS): the zap request the page builds, when it is signed (only by a
// paired signer with posting approved), the server's check of it, the zap's description hash, and
// every way it falls back to a plain boost. Everything is made up: no relay, wallet or address.
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { NostrCancelled, NostrClient, NostrNotReady, DEFAULT_NOSTR_SETTINGS, type NostrStorage } from '../src/lib/nostr/client.ts';
import type { SavedSession, Signer } from '../src/lib/nostr/signer.ts';
import { planZap, signZap, zapRequest, type ZapPlan } from '../src/lib/nostr/zap.ts';
import { QrBoosts } from '../server/payments/qr.ts';
import { requestInvoice } from '../server/payments/lnurl.ts';
import { checkZapRequest, isNostrPubkey, recipientKey, zapReceiptKey } from '../server/payments/zap.ts';
import { decodeInvoice } from '../server/payments/bolt11.ts';
import { sha256 } from './invoice-fixtures.ts';
import { fakeAddress } from './lnurl-fixtures.ts';

const NOW = 1_800_000_000_000;
const listener = generateSecretKey();
const LISTENER = getPublicKey(listener);
const RECIPIENT = getPublicKey(generateSecretKey());
const RECEIPTS = getPublicKey(generateSecretKey());
const RELAYS = ['wss://relay.example.com', 'wss://relay2.example.com'];
const ADDRESS = 'alice@pay.example.com';
const VALUE = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: ADDRESS, split: 100, fee: false }] };

const plan = (over: Partial<ZapPlan> = {}): ZapPlan => ({
  enabled: true, target: { pubkey: RECIPIENT, address: ADDRESS }, address: ADDRESS, paired: true, approved: true,
  relays: RELAYS, sats: 1000, message: 'Great show', episodeGuid: 'ep-1', showGuid: 'show-1', now: NOW, ...over,
});
const sign = (t: EventTemplate, key = listener) => finalizeEvent(t, key) as VerifiedEvent;
const signedZap = (over: Partial<EventTemplate> = {}, key = listener) => JSON.stringify(sign({ ...planZap(plan())!, ...over }, key));

describe('the zap request (kind 9734)', () => {
  it('names the relays, the amount in msats, who is zapped, and the episode and show (NIP-73)', () => {
    expect(zapRequest({ pubkey: RECIPIENT, sats: 1000, message: '  Great\nshow ', relays: RELAYS, episodeGuid: 'ep-1', showGuid: 'show-1', createdAt: 1_800_000_000 })).toEqual({
      kind: 9734,
      created_at: 1_800_000_000,
      content: 'Great show', // cleaned exactly as the server cleans the message
      tags: [
        ['relays', ...RELAYS],
        ['amount', '1000000'],
        ['p', RECIPIENT],
        ['i', 'podcast:item:guid:ep-1'], ['k', 'podcast:item:guid'],
        ['i', 'podcast:guid:show-1'], ['k', 'podcast:guid'],
      ],
    });
  });

  it('only wss relays, each once, eight at most; no e or a tag; without guids, no i tags', () => {
    const many = ['ws://plain.example.com', 'https://x.example.com', ...RELAYS, RELAYS[0]!, ...Array.from({ length: 10 }, (_, i) => `wss://r${i}.example.com`)];
    const t = zapRequest({ pubkey: RECIPIENT, sats: 21, message: '', relays: many, createdAt: 1 })!;
    expect(t.tags[0]).toEqual(['relays', ...RELAYS, ...Array.from({ length: 6 }, (_, i) => `wss://r${i}.example.com`)]);
    expect(t.tags.map((x) => x[0])).toEqual(['relays', 'amount', 'p']);
  });

  it('none without a wss relay, a valid key or a whole amount', () => {
    expect(zapRequest({ pubkey: RECIPIENT, sats: 1, message: '', relays: ['ws://x.example.com'], createdAt: 1 })).toBeNull();
    expect(zapRequest({ pubkey: 'npub1xyz', sats: 1, message: '', relays: RELAYS, createdAt: 1 })).toBeNull();
    expect(zapRequest({ pubkey: RECIPIENT, sats: 0.5, message: '', relays: RELAYS, createdAt: 1 })).toBeNull();
  });
});

describe('when the page makes one (planZap): every condition, else a plain boost', () => {
  it('all there: the request, to the target’s key, timed now', () => {
    const t = planZap(plan())!;
    expect(t.tags.find((x) => x[0] === 'p')).toEqual(['p', RECIPIENT]);
    expect(t.created_at).toBe(NOW / 1000);
  });
  it.each<[string, Partial<ZapPlan>]>([
    ['ZAPS off', { enabled: false }],
    ['no signer paired', { paired: false }],
    ['posting not approved', { approved: false }],
    ['the address doesn’t take zaps (no target)', { target: null }],
    ['the target is for another address', { target: { pubkey: RECIPIENT, address: 'bob@pay.example.com' } }],
    ['no recipient address', { address: undefined }],
    ['no wss relay', { relays: ['ws://relay.example.com'] }],
    ['a bad key', { target: { pubkey: 'zz', address: ADDRESS } }],
  ])('%s: none', (_why, over) => {
    expect(planZap(plan(over))).toBeNull();
  });
});

describe('signing it (signZap): only exactly what was asked, else a plain boost', () => {
  const template = planZap(plan())!;
  it('signed: the event as JSON (what goes in `nostr`)', async () => {
    const got = await signZap(template, async (t) => sign(t));
    expect(JSON.parse(got!)).toMatchObject({ kind: 9734, pubkey: LISTENER, tags: template.tags, content: template.content });
  });
  it('refused, too slow, Back, or something else signed: null', async () => {
    expect(await signZap(template, async () => { throw new Error('rejected'); })).toBeNull();
    let seen: AbortSignal | undefined;
    expect(await signZap(template, (_t, o) => { seen = o.signal; return new Promise(() => undefined); }, { timeoutMs: 10 })).toBeNull();
    expect(seen?.aborted).toBe(true); // the signer's wait is called off too
    const back = new AbortController();
    const waiting = signZap(template, () => new Promise(() => undefined), { signal: back.signal });
    back.abort();
    expect(await waiting).toBeNull();
    expect(await signZap(template, async (t) => sign({ ...t, content: 'something else' }))).toBeNull();
    expect(await signZap(template, async (t) => sign({ ...t, tags: [...t.tags, ['e', 'x']] }))).toBeNull();
  });
  it('no request: the signer is never asked', async () => {
    const signer = vi.fn();
    expect(await signZap(null, signer)).toBeNull();
    expect(signer).not.toHaveBeenCalled();
  });
});

describe('no zap is ever signed without a paired signer and approved posting (NostrClient.sign)', () => {
  const session: SavedSession = { clientSecret: '00'.repeat(32), bunker: { pubkey: RECEIPTS, relays: RELAYS, secret: null }, userPubkey: LISTENER };
  const storage = (saved: SavedSession | null, approvedAt: number | null): NostrStorage => ({ load: () => ({ session: saved, settings: { ...DEFAULT_NOSTR_SETTINGS, approvedAt } }), save: () => undefined });
  const signer = () => ({ getPublicKey: async () => LISTENER, signEvent: vi.fn(async (t: EventTemplate) => sign(t)) }) satisfies Signer;
  const make = (saved: SavedSession | null, approvedAt: number | null) => {
    const s = signer();
    const resume = vi.fn(() => s);
    return { s, resume, c: new NostrClient(storage(saved, approvedAt), { publish: vi.fn() } as never, () => RELAYS, resume) };
  };
  const template = planZap(plan())!;

  it('not paired: refused, and no signer is even resumed', async () => {
    const { c, resume, s } = make(null, Date.now());
    await expect(c.sign(template)).rejects.toBeInstanceOf(NostrNotReady);
    expect(resume).not.toHaveBeenCalled();
    expect(s.signEvent).not.toHaveBeenCalled();
  });
  it('paired, posting not approved: refused, nothing signed', async () => {
    const { c, resume, s } = make(session, null);
    await expect(c.sign(template)).rejects.toBeInstanceOf(NostrNotReady);
    expect(resume).not.toHaveBeenCalled();
    expect(s.signEvent).not.toHaveBeenCalled();
  });
  it('paired and approved: signed, and nothing posted (the address gets it, not the relays)', async () => {
    const { c, s } = make(session, Date.now());
    const publish = vi.fn();
    (c as unknown as { publish: unknown }).publish = publish;
    const event = await c.sign(template);
    expect(event.kind).toBe(9734);
    expect(s.signEvent).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });
  it('unpaired while the phone was signing: not used', async () => {
    const x = make(session, Date.now());
    let finish!: () => void;
    x.s.signEvent.mockImplementationOnce((t: EventTemplate) => new Promise((r) => { finish = () => r(sign(t)); }));
    const waiting = x.c.sign(template);
    await Promise.resolve();
    x.c.session = null;
    finish();
    await expect(waiting).rejects.toBeInstanceOf(NostrCancelled);
  });
});

describe('the server’s check of a zap request', () => {
  const want = { p: RECIPIENT, amountMsats: 1_000_000, message: 'Great show', now: NOW };
  it('exactly this zap, signed: used', () => {
    expect(checkZapRequest(signedZap(), want)?.pubkey).toBe(LISTENER);
  });
  const tags = planZap(plan())!.tags;
  const without = (name: string) => tags.filter((t) => t[0] !== name);
  it.each<[string, () => string]>([
    ['not JSON', () => '{nope'],
    ['another kind', () => signedZap({ kind: 1 })],
    ['another recipient', () => signedZap({ tags: [...without('p'), ['p', LISTENER]] })],
    ['two p tags', () => signedZap({ tags: [...tags, ['p', LISTENER]] })],
    ['another amount', () => signedZap({ tags: [...without('amount'), ['amount', '999000']] })],
    ['no amount', () => signedZap({ tags: without('amount') })],
    ['no relays', () => signedZap({ tags: without('relays') })],
    ['a ws:// relay', () => signedZap({ tags: [['relays', 'ws://relay.example.com'], ...without('relays')] })],
    ['another message', () => signedZap({ content: 'Something else' })],
    ['too old', () => signedZap({ created_at: NOW / 1000 - 3600 })],
    ['zapping an event (e tag)', () => signedZap({ tags: [...tags, ['e', 'a'.repeat(64)]] })],
    ['a bad signature', () => JSON.stringify({ ...JSON.parse(signedZap()), created_at: NOW / 1000 + 1 })],
  ])('%s: not used', (_why, json) => {
    expect(checkZapRequest(json(), want)).toBeNull();
  });
});

describe('an address that takes zaps', () => {
  it('allowsNostr true and a key on the curve, nothing less', () => {
    expect(zapReceiptKey({ allowsNostr: true, nostrPubkey: RECEIPTS })).toBe(RECEIPTS);
    expect(zapReceiptKey({ allowsNostr: 'true', nostrPubkey: RECEIPTS })).toBeNull();
    expect(zapReceiptKey({ nostrPubkey: RECEIPTS })).toBeNull();
    expect(zapReceiptKey({ allowsNostr: true, nostrPubkey: 'f'.repeat(64) })).toBeNull(); // not a point
    expect(zapReceiptKey({ allowsNostr: true, nostrPubkey: RECEIPTS.toUpperCase() })).toBeNull();
    expect(isNostrPubkey(RECIPIENT)).toBe(true);
  });
  it('the recipient’s key: NIP-05 on the address’s own name and domain', async () => {
    const asked: string[] = [];
    const getJson = async (url: string) => { asked.push(url); return { names: { alice: RECIPIENT, bob: LISTENER } }; };
    expect(await recipientKey(ADDRESS, getJson)).toBe(RECIPIENT);
    expect(asked).toEqual(['https://pay.example.com/.well-known/nostr.json?name=alice']);
    expect(await recipientKey(ADDRESS, async () => ({ names: { bob: LISTENER } }))).toBeNull();
    expect(await recipientKey(ADDRESS, async () => ({ names: { alice: 'npub1' } }))).toBeNull();
    expect(await recipientKey(ADDRESS, async () => { throw new Error('down'); })).toBeNull();
  });
});

/** A made-up address that takes zaps (unless `params` says not), answering NIP-05 for alice, and an honest zap server: a zap's invoice describes the zap request. */
function zapAddress(o: { params?: Record<string, unknown>; nip05?: unknown; describe?: 'zap' | 'metadata' } = {}) {
  let last = '';
  const base = fakeAddress({
    now: () => NOW,
    params: { allowsNostr: true, nostrPubkey: RECEIPTS, ...o.params },
    invoice: (good) => {
      const zap = new URL(last).searchParams.get('nostr');
      return zap && (o.describe ?? 'zap') === 'zap' ? { ...good, descriptionHash: sha256(zap) } : good;
    },
  });
  const getJson = async (url: string) => {
    last = url;
    if (url.includes('/.well-known/nostr.json')) { base.urls.push(url); return o.nip05 ?? { names: { alice: RECIPIENT } }; }
    return base.getJson(url);
  };
  return { ...base, getJson, callbacks: () => base.urls.filter((u) => new URL(u).pathname === '/cb').map((u) => new URL(u).searchParams) };
}

describe('the invoice for a zap (LNURL callback)', () => {
  it('the request goes in `nostr`, with the amount and no comment; the description hash is the request’s SHA-256', async () => {
    const a = zapAddress();
    const zap = signedZap();
    const got = await requestInvoice(ADDRESS, 1_000_000, 'Great show', a.getJson, () => NOW, zap);
    expect(got.zap).toBe(true);
    const [cb] = a.callbacks();
    expect(cb!.get('nostr')).toBe(zap);
    expect(cb!.get('amount')).toBe('1000000');
    expect(cb!.has('comment')).toBe(false);
    expect(decodeInvoice(got.invoice).descriptionHash).toBe(sha256(zap));
  });
  it('a zap’s invoice that describes the metadata instead: refused', async () => {
    const a = zapAddress({ describe: 'metadata' });
    await expect(requestInvoice(ADDRESS, 1_000_000, undefined, a.getJson, () => NOW, signedZap())).rejects.toThrow('The invoice is not for this zap (its description hash does not match)');
  });
  it('a plain boost to an address that takes zaps: the metadata’s hash, as always', async () => {
    const a = zapAddress();
    const got = await requestInvoice(ADDRESS, 1_000_000, 'Hi', a.getJson, () => NOW);
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
    expect(a.callbacks()[0]!.get('comment')).toBe('Hi');
  });
  it('a zap request for an address that doesn’t take zaps: a plain boost, the request not passed on', async () => {
    const a = zapAddress({ params: { allowsNostr: false } });
    const got = await requestInvoice(ADDRESS, 1_000_000, 'Hi', a.getJson, () => NOW, signedZap());
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
  });
});

describe('QR boosts with zaps (QrBoosts): a zap only when everything is there', () => {
  const synced = async () => true;
  const boosts = (a: ReturnType<typeof zapAddress>, zaps = true) => new QrBoosts(a.getJson, () => NOW, synced, zaps);
  const ask = (q: QrBoosts, zap?: string, over: Record<string, unknown> = {}) => q.invoice({ sats: 1000, message: 'Great show', value: VALUE, ...(zap ? { zap } : {}), ...over } as never);

  it('all there: a zap', async () => {
    const a = zapAddress();
    expect(await boosts(a).zapTarget(VALUE)).toEqual({ pubkey: RECIPIENT, address: ADDRESS });
    const got = await ask(boosts(a), signedZap());
    expect(got.zap).toBe(true);
    expect(a.callbacks()[0]!.has('nostr')).toBe(true);
  });

  it('ZAPS off: no target, and a zap request is ignored (not even NIP-05 is asked)', async () => {
    const a = zapAddress();
    expect(await boosts(a, false).zapTarget(VALUE)).toBeNull();
    const got = await ask(boosts(a, false), signedZap());
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
    expect(a.urls.some((u) => u.includes('nostr.json'))).toBe(false);
  });

  it.each<[string, Parameters<typeof zapAddress>[0]]>([
    ['allowsNostr missing', { params: { allowsNostr: undefined } }],
    ['no receipt key', { params: { nostrPubkey: undefined } }],
    ['a receipt key off the curve', { params: { nostrPubkey: 'f'.repeat(64) } }],
    ['no NIP-05 for the name', { nip05: { names: {} } }],
    ['NIP-05 with a bad key', { nip05: { names: { alice: 'nope' } } }],
  ])('%s: no target, and a plain boost', async (_why, o) => {
    const a = zapAddress(o);
    expect(await boosts(a).zapTarget(VALUE)).toBeNull();
    const got = await ask(boosts(a), signedZap());
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
  });

  it.each<[string, () => string, Record<string, unknown>?]>([
    ['for someone else', () => signedZap({ tags: [['relays', ...RELAYS], ['amount', '1000000'], ['p', LISTENER]] })],
    ['for another amount', () => signedZap(), { sats: 500 }],
    ['with another message', () => signedZap(), { message: 'Changed' }],
    ['not signed right', () => JSON.stringify({ ...JSON.parse(signedZap()), sig: '0'.repeat(128) })],
  ])('a zap request %s: a plain boost, the request not passed on', async (_why, zap, over) => {
    const a = zapAddress();
    const got = await ask(boosts(a), zap(), over);
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
  });
});
