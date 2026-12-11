// @vitest-environment node
// NIP-57 zaps for QR boosts (ZAPS): the zap request the page builds, when it is signed (only by a
// paired signer with posting approved), the server's check of it, the zap's description hash, and
// every way it falls back to a plain boost. Everything is made up: no relay, wallet or address.
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';

// The NIP-46 signer, made up: nothing here may reach a relay. Only what it is made with is seen.
const nip46 = vi.hoisted(() => ({
  fromBunker: vi.fn(() => ({ getPublicKey: async () => '', signEvent: async () => { throw new Error('made up'); } })),
  fromURI: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock('nostr-tools/nip46', async (original) => ({ ...await original<Record<string, unknown>>(), BunkerSigner: nip46 }));
import { NostrCancelled, NostrClient, NostrNotReady, PhoneNotAnswering, DEFAULT_NOSTR_SETTINGS, type NostrStorage } from '../src/lib/nostr/client.ts';
import type { SavedSession, Signer } from '../src/lib/nostr/signer.ts';
import { isPublicEpisodeGuid } from '../shared/payments.ts';
import { narrowZapIds, planZap, publicZapIds, signZap, ZAP_SIGN_TIMEOUT_MS, zapDisclosure, zapRequest, type ZapPlan } from '../src/lib/nostr/zap.ts';
import type { Episode, Show } from '../src/lib/types.ts';
import { QrBoosts } from '../server/payments/qr.ts';
import { requestInvoice, ZapNotAccepted } from '../server/payments/lnurl.ts';
import { checkZapRequest, isNostrPubkey, recipientKey, zapReceiptKey } from '../server/payments/zap.ts';
import { decodeInvoice } from '../server/payments/bolt11.ts';
import { sha256 } from './invoice-fixtures.ts';
import { fakeAddress, metadataFor } from './lnurl-fixtures.ts';

const NOW = 1_800_000_000_000;
const listener = generateSecretKey();
const LISTENER = getPublicKey(listener);
const RECIPIENT = getPublicKey(generateSecretKey());
const RECEIPTS = getPublicKey(generateSecretKey());
const RELAYS = ['wss://relay.example.com', 'wss://relay2.example.com'];
const ADDRESS = 'alice@pay.example.com';
const VALUE = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: ADDRESS, split: 100, fee: false }] };

const SHOW_GUID = '7d9f5b8e-3c1a-4b2e-9f60-1a2b3c4d5e6f';
const plan = (over: Partial<ZapPlan> = {}): ZapPlan => ({
  enabled: true, target: { pubkey: RECIPIENT, address: ADDRESS }, address: ADDRESS, paired: true, approved: true,
  relays: RELAYS, sats: 1000, message: 'Great show', episodeGuid: 'ep-1', showGuid: SHOW_GUID, now: NOW, ...over,
});
const sign = (t: EventTemplate, key = listener) => finalizeEvent(t, key) as VerifiedEvent;
/** As the page sends it: NIP-01's seven fields, in order. */
const canonical = ({ id, pubkey, created_at, kind, tags, content, sig }: VerifiedEvent) => JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig });
const signedZap = (over: Partial<EventTemplate> = {}, key = listener) => canonical(sign({ ...planZap(plan())!, ...over }, key));

describe('the zap request (kind 9734)', () => {
  it('names the relays, the amount in msats, who is zapped, and the episode and show (NIP-73)', () => {
    expect(zapRequest({ pubkey: RECIPIENT, sats: 1000, message: '  Great\nshow ', relays: RELAYS, episodeGuid: 'ep-1', showGuid: SHOW_GUID, createdAt: 1_800_000_000 })).toEqual({
      kind: 9734,
      created_at: 1_800_000_000,
      content: 'Great show', // cleaned exactly as the server cleans the message
      tags: [
        ['relays', ...RELAYS],
        ['amount', '1000000'],
        ['p', RECIPIENT],
        ['i', 'podcast:item:guid:ep-1'], ['k', 'podcast:item:guid'],
        ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid'],
      ],
    });
  });

  it('only wss relays, each once, eight at most; no e or a tag; without guids, no i tags', () => {
    const many = ['ws://plain.example.com', 'https://x.example.com', ...RELAYS, RELAYS[0]!, ...Array.from({ length: 10 }, (_, i) => `wss://r${i}.example.com`)];
    const t = zapRequest({ pubkey: RECIPIENT, sats: 21, message: '', relays: many, createdAt: 1 })!;
    expect(t.tags[0]).toEqual(['relays', ...RELAYS, ...Array.from({ length: 6 }, (_, i) => `wss://r${i}.example.com`)]);
    expect(t.tags.map((x) => x[0])).toEqual(['relays', 'amount', 'p']);
  });

  it('relays only as a plain host (and port): one with a login, query, fragment or any path is left out', () => {
    const t = zapRequest({ pubkey: RECIPIENT, sats: 21, message: '', relays: [
      'wss://me:secret@Relay.Example.com:443/?token=abc#x', 'wss://relay.example.com/', 'wss://Relay.Example.com:443', 'wss://r.example.com:7447',
      'wss://r.example.com:7447/nostr', 'wss://invite.example.com/invite/synthetic-relay-code', 'wss://q.example.com/?', 'wss://f.example.com#', ' ws://plain.example.com ',
      // A path that parsing would tidy away is still a path, as written.
      'wss://tenant.example.com/tenant/..', 'wss://dot.example.com/.', 'wss://slashes.example.com//',
    ], createdAt: 1 })!;
    expect(t.tags[0]).toEqual(['relays', 'wss://relay.example.com', 'wss://r.example.com:7447']);
    expect(JSON.stringify(t)).not.toMatch(/secret|token|invite|synthetic|nostr"|q\.example|f\.example|tenant|dot\.|slashes/);
  });

  it('only relays with a path: no zap (a plain boost)', () => {
    expect(planZap(plan({ relays: ['wss://relay.example.com/private', 'wss://r.example.com/invite/abc'] }))).toBeNull();
  });

  it('an episode id must be public out of context too: no address, no long code', () => {
    for (const ok of ['ep-1', 'e', '7d9f5b8e-3c1a-4b2e-9f60-1a2b3c4d5e6f', 'episode-32', 'ep_32', 'S01E05']) expect(isPublicEpisodeGuid(ok), ok).toBe(true);
    for (const no of [
      'https://example.com/ep/1', 'http://x.example.com', 'www.example.com', 'ep-3f9a8b7c6d5e4f3a2b1c', 'member0182episode32token', '', 'x'.repeat(201), 'a\u0000b',
      // Links without a scheme, and anything an address is made of.
      '//members.example/episode?token=member-0182', 'members.example/ep?x=1', 'ep/1', 'ep?1', 'ep#1', 'a&b', 'a=b', 'me@example.com', 'Episode 32', 'tab\there',
      // A host name, or a scheme without slashes: no "." or ":" at all.
      'member-0182.example.com', 'https:member-0182.example.com', 'tag:example.com,2024:ep-1', 'ep.32', 'urn:uuid:7d9f5b8e-3c1a-4b2e-9f60-1a2b3c4d5e6f', 'épisode-1',
    ]) expect(isPublicEpisodeGuid(no), no).toBe(false);
  });

  it('a link as the episode guid: only the show is named', () => {
    const t = zapRequest({ pubkey: RECIPIENT, sats: 21, message: '', relays: RELAYS, episodeGuid: '//members.example/episode?token=member-0182', showGuid: SHOW_GUID, createdAt: 1 })!;
    expect(t.tags.filter((x) => x[0] === 'i' || x[0] === 'k')).toEqual([['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']]);
  });

  it('ids only as public podcast ids: a show guid that isn’t a UUID, or an episode guid with control characters, is left out', () => {
    const t = zapRequest({ pubkey: RECIPIENT, sats: 21, message: '', relays: RELAYS, episodeGuid: 'a\u0007b', showGuid: 'not-a-uuid', createdAt: 1 })!;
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

describe('which ids a zap may name (publicZapIds), as comments do', () => {
  const PUBLIC = () => true;
  const episode = (guid: string, showKey = 'https://feeds.example.com/show.xml') => ({ id: 'x', showKey, guid, title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://cdn.example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false }) as Episode;
  const show = (podcastGuid?: string, feedUrl = 'https://feeds.example.com/show.xml') => ({ key: feedUrl, feedUrl, title: 'Show', author: '', image: '', description: '', link: '', ...(podcastGuid ? { podcastGuid } : {}) }) as Show;

  it('a public show guid (lower case) and the episode’s guid', () => {
    expect(publicZapIds(episode('ep-1'), show(SHOW_GUID.toUpperCase()), PUBLIC)).toEqual({ showGuid: SHOW_GUID, episodeGuid: 'ep-1' });
  });
  it('no show guid: no ids at all (episode guids are reused)', () => {
    expect(publicZapIds(episode('ep-1'), show(), PUBLIC)).toEqual({});
  });
  it('a show not known to be public (added by address, comments not turned on): no ids at all, even ones that look fine', () => {
    const asked: string[] = [];
    expect(publicZapIds(episode('member-0182-episode-32'), show(SHOW_GUID), (key) => { asked.push(key); return false; })).toEqual({});
    expect(asked).toEqual(['https://feeds.example.com/show.xml']);
    // Every address the show goes by must be public: the episode's own feed key too.
    const ep = episode('ep-1', 'https://other.example.com/feed.xml');
    expect(publicZapIds(ep, show(SHOW_GUID), (key) => key === 'https://feeds.example.com/show.xml')).toEqual({});
  });
  it('a private feed’s ids: none that carry its address or token', () => {
    const PRIVATE = 'https://feeds.example.com/private/3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c/show.xml';
    expect(publicZapIds(episode(`${PRIVATE}#1`, PRIVATE), show(SHOW_GUID, PRIVATE), PUBLIC).episodeGuid).toBeUndefined();
    expect(publicZapIds(episode('https://feeds.example.com/ep?token=abc'), show(SHOW_GUID), PUBLIC).episodeGuid).toBeUndefined();
  });
});

describe('what the first zap says is public (zapDisclosure)', () => {
  it('exactly what the request carries', () => {
    expect(zapDisclosure(planZap(plan())!)).toBe('Public on Nostr: your account, the amount, your message and this episode.');
    expect(zapDisclosure(planZap(plan({ message: '' }))!)).toBe('Public on Nostr: your account, the amount and this episode.');
    expect(zapDisclosure(planZap(plan({ message: '', showGuid: undefined, episodeGuid: undefined }))!)).toBe('Public on Nostr: your account and the amount.');
    // Only the show named (the episode's guid can't be): "this show", not "this episode".
    expect(zapDisclosure(planZap(plan({ episodeGuid: 'member-0182.example.com' }))!)).toBe('Public on Nostr: your account, the amount, your message and this show.');
    expect(zapDisclosure(planZap(plan({ message: '', episodeGuid: undefined }))!)).toBe('Public on Nostr: your account, the amount and this show.');
  });
});

describe('the ids signed: never more than were shown at OK (narrowZapIds)', () => {
  const both = { showGuid: SHOW_GUID, episodeGuid: 'ep-1' };
  it('the same as shown: all of them', () => {
    expect(narrowZapIds(both, both)).toEqual(both);
  });
  it('withdrawn since: removed', () => {
    expect(narrowZapIds(both, {})).toEqual({});
    expect(narrowZapIds(both, { showGuid: SHOW_GUID })).toEqual({ showGuid: SHOW_GUID });
  });
  it('granted since (none shown): still none', () => {
    expect(narrowZapIds({}, both)).toEqual({});
    expect(narrowZapIds({ showGuid: SHOW_GUID }, both)).toEqual({ showGuid: SHOW_GUID });
  });
  it('changed since: removed, and an episode never without its show', () => {
    expect(narrowZapIds(both, { showGuid: SHOW_GUID, episodeGuid: 'ep-2' })).toEqual({ showGuid: SHOW_GUID });
    expect(narrowZapIds(both, { showGuid: '00000000-0000-4000-8000-000000000000', episodeGuid: 'ep-1' })).toEqual({});
  });
});

describe('the signer’s requests wait 45 s (NIP-46), not the library’s 30', () => {
  it('every signer made here is given the timeout', async () => {
    const { resumeSession, startPairing, NIP46_TIMEOUT_MS } = await import('../src/lib/nostr/signer.ts');
    expect(NIP46_TIMEOUT_MS).toBe(45_000);
    // The boost's own wait ends just after the signer's, so a timed-out request marks the account first.
    expect(ZAP_SIGN_TIMEOUT_MS).toBe(NIP46_TIMEOUT_MS + 2_000);
    resumeSession({ clientSecret: '01'.repeat(32), bunker: { pubkey: RECEIPTS, relays: RELAYS, secret: null }, userPubkey: LISTENER });
    expect(nip46.fromBunker).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ timeout: 45_000 }));
    // Paired by QR code: the signer pinned to the phone's answer is given it too.
    const { deliver, fakePool, phoneAnswer } = await import('./pairing-fakes.ts');
    nip46.fromBunker.mockClear();
    const pairing = startPairing({ relays: RELAYS, appName: 'Test', discoveryPool: fakePool, signerPool: fakePool });
    deliver(phoneAnswer(pairing.uri));
    pairing.cancel(); // the made-up signer never answers: nothing more to wait for
    expect(nip46.fromBunker).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ secret: null }), expect.objectContaining({ timeout: 45_000 }));
  });
});

describe('signing it (signZap): only exactly what was asked, else a plain boost', () => {
  const template = planZap(plan())!;
  it('signed: the event as JSON (what goes in `nostr`), its seven fields in order and nothing else', async () => {
    const event = sign(template);
    const got = await signZap(template, async () => ({ ...event, extra: 'x' }) as VerifiedEvent);
    expect(got).toEqual({ zap: canonical(event), noAnswer: false });
  });
  it('refused, too slow, Back, or something else signed: null', async () => {
    expect(await signZap(template, async () => { throw new Error('rejected'); })).toEqual({ zap: null, noAnswer: false });
    let seen: AbortSignal | undefined;
    expect(await signZap(template, (_t, o) => { seen = o.signal; return new Promise(() => undefined); }, { timeoutMs: 10 })).toEqual({ zap: null, noAnswer: true });
    expect(seen?.aborted).toBe(true); // the signer's wait is called off too
    const back = new AbortController();
    const waiting = signZap(template, () => new Promise(() => undefined), { signal: back.signal });
    back.abort();
    expect(await waiting).toEqual({ zap: null, noAnswer: false }); // Back: not "didn't answer"
    expect(await signZap(template, async (t) => sign({ ...t, content: 'something else' }))).toEqual({ zap: null, noAnswer: false });
    expect(await signZap(template, async (t) => sign({ ...t, tags: [...t.tags, ['e', 'x']] }))).toEqual({ zap: null, noAnswer: false });
  });
  it('the phone not answering is told from a no, for this attempt only', async () => {
    // The signer's own wait ran out (PhoneNotAnswering), then the next attempt is declined.
    expect(await signZap(template, async () => { throw new PhoneNotAnswering(); })).toEqual({ zap: null, noAnswer: true });
    expect(await signZap(template, async () => { throw new Error('declined'); })).toEqual({ zap: null, noAnswer: false });
  });
  it('no request: the signer is never asked', async () => {
    const signer = vi.fn();
    expect(await signZap(null, signer)).toEqual({ zap: null, noAnswer: false });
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
    ['a bad signature', () => signedZap().replace(`"created_at":${NOW / 1000}`, `"created_at":${NOW / 1000 + 1}`)],
    // Only the exact form the page makes: nothing can ride along outside the signature.
    ['an extra top-level field', () => signedZap().replace(/}$/, ',"note":"hi"}')],
    ['the fields in another order', () => { const { sig, ...rest } = JSON.parse(signedZap()) as VerifiedEvent; return JSON.stringify({ sig, ...rest }); }],
    ['spaces in the JSON', () => JSON.stringify(JSON.parse(signedZap()), null, 1)],
    ['a repeated key', () => signedZap().replace('"kind":9734', '"kind":9734,"kind":9734')],
    ['another tag', () => signedZap({ tags: [...tags, ['t', 'podcast']] })],
    ['an amount tag with more in it', () => signedZap({ tags: [...without('amount'), ['amount', '1000000', 'lnurl1xyz']] })],
    ['a relay with a token', () => signedZap({ tags: [['relays', 'wss://relay.example.com/?token=abc'], ...without('relays')] })],
    ['a relay twice', () => signedZap({ tags: [['relays', RELAYS[0]!, RELAYS[0]!], ...without('relays')] })],
    ['an i that isn’t a podcast id', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'https://example.com/private?token=x'], ['k', 'podcast:item:guid']] })],
    ['a show id that isn’t a UUID', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:guid:show-1'], ['k', 'podcast:guid']] })],
    ['an i without its k', () => signedZap({ tags: without('k') })],
    ['a k without its i', () => signedZap({ tags: without('i') })],
    ['two episode ids', () => signedZap({ tags: [...tags, ['i', 'podcast:item:guid:other']] })],
    ['two episode ids, each with its k', () => signedZap({ tags: [...tags, ['i', 'podcast:item:guid:ep-2'], ['k', 'podcast:item:guid']] })],
    ['two episode ids and one comma-joined k', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:ep-1'], ['i', 'podcast:item:guid:ep-2'], ['k', 'podcast:item:guid,podcast:item:guid']] })],
    ['no ids and an empty k', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['k', '']] })],
    ['a k of the other kind', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:ep-1'], ['k', 'podcast:guid']] })],
    ['an episode id that is an address', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:https://example.com/ep/1'], ['k', 'podcast:item:guid']] })],
    ['an episode id with a long code in it', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:member-3f9a8b7c6d5e4f3a2b1c'], ['k', 'podcast:item:guid']] })],
    ['a fractional created_at', () => signedZap({ created_at: NOW / 1000 + 0.5 })],
    ['a relay with a path', () => signedZap({ tags: [['relays', 'wss://relay.example.com/invite/abc'], ...without('relays')] })],
    ['a relay with a path parsing would tidy away', () => signedZap({ tags: [['relays', 'wss://relay.example.com/tenant/..'], ...without('relays')] })],
    ['an episode id without the show’s', () => signedZap({ tags: tags.filter((t) => !(t[0] === 'i' && t[1]!.startsWith('podcast:guid:')) && !(t[0] === 'k' && t[1] === 'podcast:guid')) })],
    ['an episode id that is a link without a scheme', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid://members.example/episode?token=member-0182'], ['k', 'podcast:item:guid'], ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']] })],
    ['an episode id that is a host name', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:member-0182.example.com'], ['k', 'podcast:item:guid'], ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']] })],
    ['an episode id that is a scheme and host', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:https:member-0182.example.com'], ['k', 'podcast:item:guid'], ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']] })],
    ['an episode id that is a bare host and path', () => signedZap({ tags: [...without('i').filter((t) => t[0] !== 'k'), ['i', 'podcast:item:guid:members.example/ep?x=1'], ['k', 'podcast:item:guid'], ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']] })],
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
  it('the recipient’s key: NIP-05 on the address’s own name and domain, never through a redirect', async () => {
    const asked: [string, unknown][] = [];
    const getJson = async (url: string, options?: unknown) => { asked.push([url, options]); return { names: { alice: RECIPIENT, bob: LISTENER } }; };
    expect(await recipientKey(ADDRESS, getJson)).toBe(RECIPIENT);
    expect(asked).toEqual([['https://pay.example.com/.well-known/nostr.json?name=alice', { noRedirects: true }]]);
    expect(await recipientKey(ADDRESS, async () => ({ names: { bob: LISTENER } }))).toBeNull();
    expect(await recipientKey(ADDRESS, async () => ({ names: { alice: 'npub1' } }))).toBeNull();
    expect(await recipientKey(ADDRESS, async () => { throw new Error('down'); })).toBeNull();
  });
});

/** A made-up address that takes zaps (unless `params` says not), answering NIP-05 for alice, and an honest zap server: a zap's invoice describes the zap request. */
function zapAddress(o: {
  params?: Record<string, unknown>; nip05?: unknown; describe?: 'zap' | 'metadata' | 'reserialised'; plainHash?: string; amountOff?: boolean;
  /** The zap's invoice only (the one asked for with `nostr`): dated ahead of this PC's clock, or with too little time left. */
  zapTimeOff?: 'future' | 'expiring';
  /** Hands out the very same invoice to every callback (a server that ignores `nostr`). */
  sameInvoice?: boolean;
} = {}) {
  let last = '';
  let first: string | undefined;
  const base = fakeAddress({
    now: () => NOW,
    params: { allowsNostr: true, nostrPubkey: RECEIPTS, ...o.params },
    invoice: (good) => {
      const zap = new URL(last).searchParams.get('nostr');
      const amount = o.amountOff ? { amount: '1n' } : {};
      const time = !zap ? {} : o.zapTimeOff === 'future' ? { timestamp: good.timestamp + 60 } : o.zapTimeOff === 'expiring' ? { expiry: 10 } : {};
      if (zap && (o.describe ?? 'zap') === 'zap') return { ...good, ...amount, ...time, descriptionHash: sha256(zap) };
      // A server that re-serialises the request before hashing it (spaces added).
      if (zap && o.describe === 'reserialised') return { ...good, ...amount, ...time, descriptionHash: sha256(JSON.stringify(JSON.parse(zap), null, 1)) };
      return { ...good, ...amount, ...time, ...(!zap && o.plainHash ? { descriptionHash: o.plainHash } : {}) };
    },
    ...(o.sameInvoice ? { answer: (pr: string) => ({ pr: (first ??= pr) }) } : {}),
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
  it('a zap’s invoice that describes the metadata instead: refused, as a zap the server didn’t accept', async () => {
    const a = zapAddress({ describe: 'metadata' });
    const asked = requestInvoice(ADDRESS, 1_000_000, undefined, a.getJson, () => NOW, signedZap());
    await expect(asked).rejects.toThrow('The invoice is not for this zap (its description hash does not match)');
    await expect(asked).rejects.toBeInstanceOf(ZapNotAccepted);
  });
  it('`nostr` is percent-encoded as NIP-57 has it: a space is %20, never +', async () => {
    const a = zapAddress();
    const zap = signedZap({ content: 'Great show' });
    expect(zap).toContain(' ');
    await requestInvoice(ADDRESS, 1_000_000, undefined, a.getJson, () => NOW, zap);
    const url = a.urls.find((u) => new URL(u).pathname === '/cb')!;
    const raw = url.slice(url.indexOf('nostr=') + 'nostr='.length);
    expect(raw).toBe(encodeURIComponent(zap));
    expect(raw).toContain('%20');
    expect(raw).not.toContain('+');
    expect(new URL(url).searchParams.get('amount')).toBe('1000000');
  });
  it('the callback’s own `nostr`, `amount` and `comment` (and its fragment) are dropped: each is sent once, as set here', async () => {
    const a = zapAddress({ params: { callback: 'https://pay.example.com/cb?id=1&nostr=x#frag' } });
    const zap = signedZap();
    await requestInvoice(ADDRESS, 1_000_000, 'Great show', a.getJson, () => NOW, zap);
    const asked = a.urls.filter((u) => new URL(u).pathname === '/cb');
    expect(asked).toEqual([`https://pay.example.com/cb?id=1&amount=1000000&nostr=${encodeURIComponent(zap)}`]);
    const b = zapAddress({ params: { callback: 'https://pay.example.com/cb?amount=5&id=1&comment=old&nostr=x&nostr=y#frag' } });
    await requestInvoice(ADDRESS, 1_000_000, 'Hi', b.getJson, () => NOW);
    expect(b.urls.filter((u) => new URL(u).pathname === '/cb')).toEqual(['https://pay.example.com/cb?id=1&amount=1000000&comment=Hi']);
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

  it.each<['metadata' | 'reserialised']>([['metadata'], ['reserialised']])('the recipient’s server makes an invoice that isn’t for the zap (%s): asked once more as a plain boost, and said so', async (describe) => {
    const a = zapAddress({ describe });
    const got = await ask(boosts(a), signedZap());
    expect([got.zap, got.zapRefused]).toEqual([false, true]);
    const [first, second, third] = a.callbacks();
    expect(first!.has('nostr')).toBe(true);
    expect(second!.has('nostr')).toBe(false);
    expect(second!.get('comment')).toBe('Great show'); // the plain boost's message rules
    expect(second!.get('amount')).toBe('1000000');
    expect(third).toBeUndefined(); // once only
    // The code is the plain boost's invoice, never the one that failed its checks.
    expect(got.invoice).toBe(a.issued[1]!.invoice);
    expect(decodeInvoice(got.invoice).descriptionHash).toBe(sha256(metadataFor(ADDRESS)));
  });

  it('the plain boost asked for after it fails its own checks too: no code at all', async () => {
    const a = zapAddress({ describe: 'metadata', plainHash: sha256('something else') });
    await expect(ask(boosts(a), signedZap())).rejects.toThrow('The invoice is not for this Lightning address');
    expect(a.callbacks()).toHaveLength(2);
  });

  it.each<[string, Parameters<typeof zapAddress>[0], string]>([
    ['its amount', { amountOff: true }, 'The invoice amount does not match'],
    ['its amount, and not for the zap', { amountOff: true, describe: 'metadata' }, 'The invoice amount does not match'],
    ['dated in the future, and not for the zap', { zapTimeOff: 'future', describe: 'metadata' }, 'The recipient’s invoice is dated in the future: check this PC’s clock'],
    ['too little time left, and not for the zap', { zapTimeOff: 'expiring', describe: 'metadata' }, 'That code had too little time left. Make a new one.'],
  ])('a zap invoice that fails another check (%s): that error, not asked again, no code', async (_, o, message) => {
    const a = zapAddress(o);
    const asked = ask(boosts(a), signedZap());
    await expect(asked).rejects.toThrow(message);
    await expect(asked).rejects.not.toBeInstanceOf(ZapNotAccepted);
    expect(a.callbacks()).toHaveLength(1);
  });

  it('a server that ignores `nostr` and sends the same (metadata-bound) invoice again: refused, no code', async () => {
    const a = zapAddress({ describe: 'metadata', sameInvoice: true });
    await expect(ask(boosts(a), signedZap())).rejects.toThrow('The recipient’s server sent the invoice it made for the zap again');
    // That invoice is bound to the metadata: it would have passed every plain-boost check.
    expect(decodeInvoice(a.issued[0]!.invoice).descriptionHash).toBe(sha256(metadataFor(ADDRESS)));
    const [first, second, third] = a.callbacks();
    expect(first!.has('nostr')).toBe(true);
    expect(second!.has('nostr')).toBe(false);
    expect(third).toBeUndefined();
  });

  it('the plain boost asked for after a refused zap never carries the callback’s own `nostr`', async () => {
    const a = zapAddress({ describe: 'metadata', params: { callback: 'https://pay.example.com/cb?id=1&nostr=x#frag' } });
    const got = await ask(boosts(a), signedZap());
    expect(got.zapRefused).toBe(true);
    const asked = a.urls.filter((u) => new URL(u).pathname === '/cb');
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe('https://pay.example.com/cb?id=1&amount=1000000&comment=Great+show');
  });

  it('a zap that went through: zapRefused never said', async () => {
    const got = await ask(boosts(zapAddress()), signedZap());
    expect(got.zap).toBe(true);
    expect(got).not.toHaveProperty('zapRefused');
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
    ['not signed right', () => signedZap().replace(/"sig":"[0-9a-f]+"/, `"sig":"${'0'.repeat(128)}"`)],
  ])('a zap request %s: a plain boost, the request not passed on', async (_why, zap, over) => {
    const a = zapAddress();
    const got = await ask(boosts(a), zap(), over);
    expect(got.zap).toBe(false);
    expect(a.callbacks()[0]!.has('nostr')).toBe(false);
  });
});
