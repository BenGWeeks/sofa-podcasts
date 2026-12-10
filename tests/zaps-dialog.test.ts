// The boost dialog with ZAPS on: "Zap" only when it really is one, the first-zap notice, the
// phone's signer asked only when paired with posting approved, and a silent fall back to a plain
// QR boost ("Boost to") whenever anything is missing or fails. No relay, signer or wallet is real.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import type { Episode } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';
import { EPISODE_ID, feedXml } from './value-feed.ts';

const flags = vi.hoisted(() => ({ ZAPS: true }));
vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: false, AUTO_STATUS: false, get ZAPS() { return flags.ZAPS; } }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

const listener = generateSecretKey();
const RECIPIENT = getPublicKey(generateSecretKey());
const ADDRESS = 'alice@pay.example.com';

const asked: string[] = [];
/** The bodies of the invoice requests. */
const invoiceAsks: Record<string, unknown>[] = [];
let feed = '';
/** What the server says the recipient's zap target is. */
let target: unknown = { pubkey: RECIPIENT, address: ADDRESS };
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  asked.push(key);
  if (key === 'GET /api/payment-details') return new Response(feed, { headers: { 'x-final-url': 'https://example.com/feed' } });
  if (key === 'POST /api/qr/zap-target') return new Response(JSON.stringify({ target }));
  if (key === 'POST /api/qr/invoice') {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    invoiceAsks.push(body);
    // An honest server: a zap only when a zap request came (it checks it; here, that it is there).
    return new Response(JSON.stringify({ id: 'q1', invoice: 'lnbc10u1pfake', recipient: 'Alice', address: ADDRESS, sats: body.sats, expiresAt: Date.now() + 600_000, expiresInMs: 600_000, showForMs: 600_000, verifiable: false, zap: typeof body.zap === 'string' }));
  }
  return new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const { TipFeeds } = await import('../src/lib/feed/tip-feeds.ts');
const { memoryKV } = await import('../src/lib/kv.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;

const VALUE: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: ADDRESS, split: 100, fee: false }] };
const episode = { id: EPISODE_ID, showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value: VALUE } as Episode;
const text = () => document.body.textContent ?? '';
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const settle = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const NOTICE = 'This zap is public on Nostr, from your account.';
let component: Record<string, unknown> | null = null;
let sign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  asked.length = 0;
  invoiceAsks.length = 0;
  localStorage.clear();
  flags.ZAPS = true;
  target = { pubkey: RECIPIENT, address: ADDRESS };
  app.nostrPaired = true;
  app.nostrApproved = true;
  app.config = { ...app.config, nostrRelays: ['wss://relay.example.com'] };
  sign = vi.fn(async (t: EventTemplate) => finalizeEvent(t, listener) as VerifiedEvent);
  app.nostr.sign = sign as never;
});
afterEach(async () => { if (component) await unmount(component); component = null; });

async function open() {
  feed = feedXml(VALUE);
  app.tipFeeds = new TipFeeds(memoryKV());
  await app.tipFeeds.confirm('https://example.com/feed', { finalUrl: 'https://example.com/feed' }, await app.tipFeeds.get('https://example.com/feed'));
  component = mount(BoostDialog, { target: document.body, props: { dialog: { kind: 'boost', episode, show: { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', podcastGuid: 'show-guid' } } as never } });
  flushSync();
  await vi.waitFor(() => { flushSync(); if (text().includes('Checking payment details')) throw new Error('still checking'); });
  await settle();
}
async function showCode() {
  byKey('boost-qr')!.click();
  await settle(40);
}
const plain = () => {
  expect(text()).toContain('Boost to Alice');
  expect(text()).not.toMatch(/\bZap\b/);
  expect(text()).not.toContain(NOTICE);
};

describe('a zap, when everything is there', () => {
  it('says "Zap" and, the first time, that it is public; the phone signs it; the code says "Zap"', async () => {
    await open();
    expect(text()).toContain('Zap Alice (alice@pay.example.com)');
    expect(byKey('zap-public')!.textContent).toBe(NOTICE);
    expect(byKey('boost-qr')!.textContent).toContain('Show QR code for');
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    const template = sign.mock.calls[0]![0] as EventTemplate;
    expect(template.kind).toBe(9734);
    expect(template.tags).toEqual([['relays', 'wss://relay.example.com'], ['amount', '1000000'], ['p', RECIPIENT], ['i', 'podcast:item:guid:e'], ['k', 'podcast:item:guid'], ['i', 'podcast:guid:show-guid'], ['k', 'podcast:guid']]);
    const zap = JSON.parse(invoiceAsks[0]!.zap as string);
    expect(zap).toMatchObject({ kind: 9734, tags: template.tags });
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
    // Said once: after a zap's code has been shown, not again.
    await unmount(component!); component = null;
    await open();
    expect(text()).toContain('Zap Alice');
    expect(byKey('zap-public')).toBeNull();
  });

  it('waiting for the signer: it says so; Back stops the wait, and a late signature makes no code at all', async () => {
    // The phone signs only after Back.
    let signal: AbortSignal | undefined;
    sign.mockImplementation((t: EventTemplate, o: { signal: AbortSignal }) => { signal = o.signal; return new Promise((ok) => setTimeout(() => ok(finalizeEvent(t, listener)), 80)); });
    app.router.dialogs = [{ dialog: { kind: 'boost' } as never, returnFocus: null }]; // the dialog on top: Back reaches it
    try {
      await open();
      byKey('boost-qr')!.click();
      await settle();
      expect(byKey('zap-signing')!.textContent).toContain('Approve the zap on your phone');
      app.router.leaving(); // Back
      expect(signal?.aborted).toBe(true);
      await settle(150);
      expect(invoiceAsks).toEqual([]); // neither a zap nor a plain code
    } finally { app.router.dialogs = []; }
  });
});

describe('a plain boost ("Boost to") whenever anything is missing', () => {
  it('ZAPS off: no zap target asked, nothing signed', async () => {
    flags.ZAPS = false;
    await open();
    plain();
    await showCode();
    expect(asked).not.toContain('POST /api/qr/zap-target');
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });

  it.each<[string, () => void]>([
    ['no signer paired', () => { app.nostrPaired = false; }],
    ['posting not approved', () => { app.nostrApproved = false; }],
  ])('%s: the zap target isn’t even asked, and nothing is signed', async (_why, set) => {
    set();
    await open();
    plain();
    await showCode();
    expect(asked).not.toContain('POST /api/qr/zap-target');
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it.each<[string, unknown]>([
    ['the address doesn’t take zaps', null],
    ['a target for another address', { pubkey: RECIPIENT, address: 'bob@pay.example.com' }],
  ])('%s: nothing signed', async (_why, t) => {
    target = t;
    await open();
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });

  it('no wss relay to name: nothing signed', async () => {
    app.config = { ...app.config, nostrRelays: ['ws://relay.example.com'] };
    await open();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it('the signer refuses: the code is a plain boost, said as one, with no error', async () => {
    sign.mockRejectedValue(new Error('rejected on the phone'));
    await open();
    await showCode();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(text()).not.toContain('rejected');
    // No zap shown: the notice is still due next time.
    expect(localStorage.getItem('sofa-podcasts:zap-public-seen')).toBeNull();
  });

  it('the server makes it a plain boost after all (zap: false): the code says "Boost to"', async () => {
    await open();
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      const res = await realFetch(path, init);
      if (!path.startsWith('/api/qr/invoice')) return res;
      return new Response(JSON.stringify({ ...(await res.json()), zap: false }));
    });
    try {
      await showCode();
    } finally { vi.stubGlobal('fetch', realFetch); }
    expect(sign).toHaveBeenCalledTimes(1);
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(localStorage.getItem('sofa-podcasts:zap-public-seen')).toBeNull();
  });
});
