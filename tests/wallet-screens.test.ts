// The boost and add-wallet dialogs, mounted with payments unlocked (as the test build has them).
// The server is faked: no wallet, relay or Lightning address is contacted.
import 'fake-indexeddb/auto';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Show } from '../src/lib/types.ts';
import { VALUE_FORMAT, type ValueBlock } from '../src/lib/value.ts';
import { EPISODE_ID, FEED_URL, feedXml, xmlOf } from './value-feed.ts';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: true, AUTO_STATUS: false, ZAPS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

let replies: Record<string, (init?: RequestInit) => unknown> = {};
/** Replies with a status other than 200. */
let statuses: Record<string, number> = {};
/** Where the payment feed was finally read from (after redirects). */
let finalUrl = FEED_URL;
/** The show as opened (its feed is confirmed for tips: see beforeEach). */
const OPENED_SHOW = { key: FEED_URL, feedUrl: FEED_URL, title: 'Show', author: '', image: '', description: '', link: '' } as Show;
const asked: string[] = [];
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  asked.push(key);
  const reply = replies[key];
  const body = reply ? await reply(init) : undefined;
  // { raw }: sent as it is (a feed's XML).
  const text = body && typeof body === 'object' && 'raw' in body ? String((body as { raw: string }).raw) : JSON.stringify(body);
  // The payment feed says where it was finally read from: by default, where the episode was opened from.
  const headers = key === 'GET /api/payment-details' ? { 'x-final-url': finalUrl } : undefined;
  return reply ? new Response(text, { status: statuses[key] ?? 200, headers }) : new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const { TipFeeds } = await import('../src/lib/feed/tip-feeds.ts');
const { memoryKV } = await import('../src/lib/kv.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const WalletDialog = (await import('../src/ui/dialogs/WalletDialog.svelte')).default;
const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
const EpisodeDialog = (await import('../src/ui/dialogs/EpisodeDialog.svelte')).default;
const { Library } = await import('../src/lib/library/library.svelte.ts');

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [
  { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 70, fee: false },
  { name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 30, fee: false },
] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock | undefined) => ({ id: EPISODE_ID, showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value }) as Episode;
const NOT_ADDED = { configured: false, walletLabel: null, keptIn: null, enabled: false, dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 };

const settle = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const text = () => document.body.textContent ?? '';
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const qr = () => document.querySelector('svg[aria-label="QR code"]');
let component: Record<string, unknown> | null = null;

/** Waits until the boost dialog has read the feed again (or failed to). */
async function checked() {
  await vi.waitFor(() => { flushSync(); if (text().includes('Checking payment details')) throw new Error('still checking'); });
}

/**
 * Boost (or Add wallet). The dialog pays only from the feed read again when it opens: unless the
 * test says otherwise, the feed has `value` as this episode's block (the saved episode has it too).
 */
async function open(kind: 'boost' | 'add-wallet', value = lnaddress) {
  if (kind === 'boost') replies['GET /api/payment-details'] ??= () => ({ raw: feedXml(value) });
  const dialog = kind === 'boost' ? { kind, episode: episode(value), show: OPENED_SHOW } : { kind };
  app.router.openDialog(dialog as never);
  component = kind === 'boost' ? mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } }) : mount(WalletDialog, { target: document.body });
  flushSync();
  if (kind === 'boost') await checked();
}

/** Boost an episode as saved (`saved`, with the show as saved), while the feed now says `feed`. */
async function openSaved(saved: Episode, show: Show | undefined, feed: string) {
  replies['GET /api/payment-details'] = () => ({ raw: feed });
  const dialog = { kind: 'boost', episode: saved, show: show ?? OPENED_SHOW };
  app.router.openDialog(dialog as never);
  component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
  flushSync();
  await checked();
}

beforeEach(async () => {
  document.body.innerHTML = '';
  asked.length = 0;
  app.toasts = [];
  app.wallet = { ...NOT_ADDED };
  // The wallet as the page has it (a test that sets app.wallet sets what the server says too).
  replies = { 'GET /api/wallet': () => app.wallet, 'POST /api/wallet/pairing/renew': () => ({ ...NOT_ADDED, pairing: true }) };
  statuses = {};
  finalUrl = FEED_URL;
  // The owner confirmed this show's feed for tips (in Boost), at the feed's own address.
  app.tipFeeds = new TipFeeds(memoryKV());
  await app.tipFeeds.confirm(FEED_URL, { finalUrl: FEED_URL }, await app.tipFeeds.get(FEED_URL));
});
afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  app.router.dialogs.length = 0;
  vi.restoreAllMocks();
});

describe('boost by QR code', () => {
  /** The server's reply: the invoice expires in `expires` ms, the code is shown for `show` ms. */
  const invoice = (expires: number, verifiable = false, show = Math.min(expires, 600_000)) => () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Alice', address: 'alice@pay.example.com', sats: 1000, expiresAt: Date.now() + expires, expiresInMs: expires, showForMs: show, verifiable });

  it('is the default: it names who it goes to and where, shows the code, and hides it when its time is up', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000, false, 1200);
    await open('boost');
    expect(text()).toContain('Boost to Alice (alice@pay.example.com)');
    expect(byKey('boost-wallet')).toBeNull(); // no wallet: QR only
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).not.toBeNull();
    expect(text()).toContain('alice@pay.example.com');
    expect(text()).toContain('Paid on your phone? Thanks!');
    await settle(2200);
    expect(qr()).toBeNull();
    // The invoice may still be paid: it doesn't claim otherwise.
    expect(text()).toContain('Code hidden. If you haven’t paid it, check your phone before making a new code.');
    expect(text()).not.toMatch(/can be paid|can't be paid|expired/);
    expect(asked).not.toContain('GET /api/qr/paid'); // the recipient can't say: not asked
  });

  const HIDDEN = 'Code hidden. If you haven’t paid it, check your phone before making a new code.';
  /** The TV never says an invoice expired or can't be paid (its clock may be wrong; the phone may still pay it). */
  const claimsNothing = () => expect(text()).not.toMatch(/expired|can.t be paid|nothing can be paid|no longer/i);

  it('a code with a second or less to show is not shown: "too little time left"', async () => {
    replies['POST /api/qr/invoice'] = invoice(900);
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code had too little time left. Make a new one.');
    claimsNothing();
  });

  it('time spent on the way counts: an answer that took long is shown for less, or not at all', async () => {
    replies['POST /api/qr/invoice'] = () => new Promise((ok) => setTimeout(() => ok(invoice(1500)()), 1000));
    await open('boost');
    byKey('boost-qr')!.click();
    await settle(1100);
    expect(qr()).toBeNull();
    expect(text()).toContain('too little time left');
    claimsNothing();
  });

  describe('with controlled clocks (the review’s cases)', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); });
    afterEach(() => { vi.useRealTimers(); });
    const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flushSync(); };
    /** Frozen monotonic clock (a sleep on a platform that pauses it). */
    const freezeMonotonic = () => vi.spyOn(performance, 'now').mockReturnValue(performance.now());

    it('an 8 s request with 60 s left: hidden on the conservative deadline, never called expired', async () => {
      replies['POST /api/qr/invoice'] = () => new Promise((ok) => setTimeout(() => ok(invoice(60_000)()), 8000));
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(8000);
      expect(qr()).not.toBeNull();
      await tick(53_000); // its deadline (60 s from asking), at the next once-a-second check
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
      await tick(30_000); // well past the invoice's own expiry: still no claim
      claimsNothing();
    });

    it('the PC clock stepped forward two minutes, one second in (59 s still payable on the phone): hidden, no claim', async () => {
      replies['POST /api/qr/invoice'] = invoice(60_000);
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(1000);
      expect(qr()).not.toBeNull();
      vi.setSystemTime(Date.now() + 120_000);
      await tick(1000);
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
      claimsNothing();
    });

    it('the clock stepped and the window focused: hidden at once, before the next tick', async () => {
      replies['POST /api/qr/invoice'] = invoice(60_000);
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(10);
      vi.setSystemTime(Date.now() + 120_000);
      window.dispatchEvent(new Event('focus'));
      flushSync();
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
      claimsNothing();
    });

    it('a PC two minutes slow asks for a 60 s invoice: shown no longer than its deadline, and never called expired', async () => {
      // The server shares the slow clock: it thinks the invoice has three minutes left.
      replies['POST /api/qr/invoice'] = invoice(180_000);
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(10);
      expect(qr()).not.toBeNull();
      await tick(181_000);
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
      claimsNothing();
    });

    it('a 15-minute sleep with a one-hour invoice (monotonic clock frozen): hidden on resume and on the next tick, past the ten-minute cap', async () => {
      for (const wake of ['focus', 'tick'] as const) {
        replies['POST /api/qr/invoice'] = invoice(3600_000);
        await open('boost');
        byKey('boost-qr')!.click();
        await tick(10);
        expect(qr()).not.toBeNull();
        const frozen = freezeMonotonic();
        vi.setSystemTime(Date.now() + 15 * 60_000);
        if (wake === 'focus') { window.dispatchEvent(new Event('focus')); flushSync(); } else await tick(1000);
        expect(qr(), wake).toBeNull();
        expect(text()).toContain(HIDDEN);
        claimsNothing();
        frozen.mockRestore();
        await unmount(component!);
        component = null;
        document.body.innerHTML = '';
      }
    });

    it('an answer that comes back at the ten-minute cap by the wall clock (598 s monotonic) is never shown', async () => {
      replies['POST /api/qr/invoice'] = () => new Promise((ok) => setTimeout(() => {
        vi.setSystemTime(Date.now() + 2100); // wall: 600.1 s; monotonic: 598 s (within the 5 s tolerance)
        ok(invoice(3600_000)());
      }, 598_000));
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(598_000);
      await tick(10);
      expect(qr()).toBeNull();
      expect(text()).toContain('too little time left');
      claimsNothing();
    });

    it('the ten-minute cap holds on the wall clock too (a monotonic clock that runs slow)', async () => {
      replies['POST /api/qr/invoice'] = invoice(3600_000);
      await open('boost');
      byKey('boost-qr')!.click();
      await tick(10);
      // Each second, the wall clock moves 1 s but the monotonic clock only 0.996 s: never 5 s apart in one step.
      const now = performance.now.bind(performance);
      let lag = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now() - lag);
      for (let i = 0; i < 601 && qr(); i++) { lag += 4; await tick(1000); }
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
    });
  });

  it('no code hidden yet: a recipient mismatch keeps its retry advice', async () => {
    replies['POST /api/qr/invoice'] = () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Mallory', address: 'mallory@pay.example.com', sats: 1000, expiresAt: Date.now() + 300_000, expiresInMs: 300_000, showForMs: 300_000, verifiable: false });
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code was for someone other than the one shown. Try again.');
  });

  it('the server refuses an invoice with 20 s left (its minimum): "too little time left", never "expired"', async () => {
    replies['POST /api/qr/invoice'] = () => ({ error: 'That code had too little time left. Make a new one.' });
    statuses['POST /api/qr/invoice'] = 400;
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code had too little time left. Make a new one.');
    claimsNothing();
  });

  it('the amount and message can’t change while the code is being made', async () => {
    let release!: () => void;
    replies['POST /api/qr/invoice'] = () => new Promise((ok) => { release = () => ok(invoice(600_000)()); });
    await open('boost');
    byKey('boost-qr')!.click();
    flushSync();
    const amounts = [...document.querySelectorAll<HTMLButtonElement>('button.amount')];
    expect(amounts.length).toBeGreaterThan(1);
    expect(amounts.every((b) => b.disabled)).toBe(true);
    expect(byKey('boost-qr')!.hasAttribute('disabled')).toBe(true);
    await vi.waitFor(() => expect(release).toBeDefined()); // asked for once the confirmed feed is checked again
    expect(amounts.every((b) => b.disabled)).toBe(true);
    release();
    await settle();
    expect(qr()).not.toBeNull();
  });

  it('a code that comes back for another amount than the one now chosen is not shown', async () => {
    replies['POST /api/qr/invoice'] = () => ({ ...invoice(600_000)(), sats: 21 });
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
  });

  it('“Hide code” hides it and says to check the phone: it cancels nothing (a scanned code may still be paid)', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000, true);
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(byKey('boost-qr-done')!.textContent).toBe('Hide code');
    expect(text()).not.toMatch(/\bCancel\b/);
    byKey('boost-qr-done')!.click();
    flushSync();
    expect(qr()).toBeNull();
    expect(text()).toContain(HIDDEN);
    claimsNothing();
    expect(asked.filter((a) => a.includes('cancel'))).toEqual([]);
  });

  it('a PC whose clock isn’t set automatically: the server’s reason is shown, and no code', async () => {
    replies['POST /api/qr/invoice'] = () => ({ error: 'This PC’s clock isn’t set automatically, so a code can’t be timed.' });
    statuses['POST /api/qr/invoice'] = 400;
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('This PC’s clock isn’t set automatically, so a code can’t be timed.');
  });

  it('is hidden at once on Back', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000);
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).not.toBeNull();
    app.router.leaving(); // the remote's Back, before the browser goes back
    flushSync();
    expect(qr()).toBeNull();
  });

  it('is hidden at once on Home (the app is hidden)', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000);
    const close = vi.spyOn(app.router, 'closeDialog').mockImplementation(() => undefined);
    await open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).not.toBeNull();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    flushSync();
    expect(qr()).toBeNull();
    expect(close).toHaveBeenCalled();
  });

  it('says it is paid only when the server has the recipient’s proof', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000, true);
    replies['GET /api/qr/paid'] = () => ({ paid: null });
    await open('boost');
    byKey('boost-qr')!.click();
    await settle(3200);
    expect(qr()).not.toBeNull();
    expect(text()).not.toContain('Paid. Thank you');
    await unmount(component!);
    component = null;
    document.body.innerHTML = '';
    asked.length = 0;
    replies['POST /api/qr/invoice'] = invoice(600_000, true);
    replies['GET /api/qr/paid'] = () => ({ paid: true });
    await open('boost');
    byKey('boost-qr')!.click();
    await settle(3200);
    expect(qr()).toBeNull();
    expect(text()).toContain('Paid. Thank you');
  });

  it('a hidden code’s check that is slow to answer doesn’t hold up the next code’s', async () => {
    let made = 0;
    replies['POST /api/qr/invoice'] = () => ({ ...invoice(600_000, true)(), id: `q${++made}` });
    let paidAsks = 0;
    // The first code's check never answers; the next code's says paid.
    replies['GET /api/qr/paid'] = () => (++paidAsks === 1 ? new Promise(() => undefined) : { paid: true });
    await open('boost');
    byKey('boost-qr')!.click();
    await settle(3200); // its first check is under way, and stuck
    expect(paidAsks).toBe(1);
    byKey('boost-qr-done')!.click();
    flushSync();
    byKey('boost-qr')!.click();
    // Asked every three seconds by the wall clock: under load a tick can come late.
    await vi.waitFor(() => { flushSync(); expect(text()).toContain('Paid. Thank you'); }, { timeout: 8000, interval: 100 });
    expect(made).toBe(2);
    expect(paidAsks).toBeGreaterThan(1);
  });

  it('a wallet that is there but switched off: Open Settings opens Settings, not Add wallet', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: false, walletLabel: 'abcd…' };
    const tabs: unknown[] = [];
    const dialogs: unknown[] = [];
    await open('boost', keysendOnly);
    vi.spyOn(app.router, 'closeDialog').mockImplementation((then?: () => void) => then?.());
    vi.spyOn(app.router, 'openTab').mockImplementation((t) => { tabs.push(t); });
    vi.spyOn(app.router, 'openDialog').mockImplementation((d) => { dialogs.push(d); });
    expect(byKey('boost-add-wallet')!.textContent).toBe('Open Settings');
    byKey('boost-add-wallet')!.click();
    expect(tabs).toEqual([{ name: 'settings' }]);
    expect(dialogs).toEqual([]);
  });

  it('a show with only keysend recipients needs a connected wallet, and points to Add wallet', async () => {
    await open('boost', keysendOnly);
    expect(text()).toContain('This show needs a connected wallet');
    expect(byKey('boost-qr')).toBeNull();
    expect(byKey('boost-add-wallet')!.textContent).toBe('Add wallet');
  });

  it('with a wallet switched on, both: the code, or one press from the wallet (after a review)', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 700, type: 'lnaddress' }, { name: 'Bob', address: 'bob@pay.example.com', sats: 300, type: 'lnaddress' }], budgetLeftSats: 1000 });
    await open('boost');
    expect(byKey('boost-qr')).not.toBeNull();
    byKey('boost-wallet')!.click();
    await settle();
    expect(text()).toContain('Bob bob@pay.example.com');
    expect(asked).not.toContain('POST /api/boost/confirm'); // nothing paid until Send
  });

  describe('the feed confirmed for tips: only by the owner, in Boost', () => {
    const B = 'https://b.example.com/feed';
    const withGuid = (xml: string, guid: string) => xml.replace('<title>Show</title>', `<title>Show</title><podcast:guid>${guid}</podcast:guid>`);
    const bob = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Bob B', type: 'lnaddress', address: 'bob-b@pay.example.com', split: 100, fee: false }] } as ValueBlock;
    const INVOICE = { id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Alice', address: 'alice@pay.example.com', sats: 1000, expiresAt: Date.now() + 300_000, expiresInMs: 300_000, showForMs: 300_000, verifiable: false };
    const PREPARED = { confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 1000, type: 'lnaddress' }], budgetLeftSats: 1000 };
    const noWayToPay = () => { expect(byKey('boost-qr')).toBeNull(); expect(byKey('boost-wallet')).toBeNull(); };
    const sendButton = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Send'));
    const payCalls = () => asked.filter((k) => k === 'POST /api/qr/invoice' || k === 'POST /api/boost/prepare' || k === 'POST /api/boost/confirm');
    const fresh = async () => { if (component) await unmount(component); component = null; app.router.dialogs.length = 0; statuses = {}; };
    const wallet = () => { app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' }; };

    it('the first tip for a show asks: the final host and the title from the dialog’s own read; nothing to pay until confirmed', async () => {
      wallet();
      app.tipFeeds = new TipFeeds(memoryKV()); // nothing confirmed yet
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      expect(text()).toContain('Tips need this show’s feed confirmed.');
      expect(byKey('boost-feed')!.textContent).toBe('Feed: example.com, “Show”');
      noWayToPay();
      expect(text()).not.toContain('alice@pay.example.com');
      const before = asked.length;
      byKey('boost-confirm-feed')!.click();
      await settle();
      expect(await app.tipFeeds.get(FEED_URL)).toMatchObject({ finalUrl: FEED_URL });
      // The usual choices, naming the recipient; nothing asked of the server in that step.
      expect(byKey('boost-qr')!.textContent).toContain('Show QR code');
      expect(text()).toContain('alice@pay.example.com');
      expect(asked.slice(before)).toEqual([]);
    });

    it('confirm, then review: nothing is paid until Send', async () => {
      wallet();
      app.tipFeeds = new TipFeeds(memoryKV());
      replies['POST /api/boost/prepare'] = () => PREPARED;
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      byKey('boost-confirm-feed')!.click();
      await settle();
      byKey('boost-wallet')!.click();
      await settle();
      expect(sendButton()).toBeDefined();
      expect(asked).not.toContain('POST /api/boost/confirm');
    });

    it('the read’s strict guid is saved with it', async () => {
      app.tipFeeds = new TipFeeds(memoryKV());
      await openSaved(episode(lnaddress), undefined, withGuid(feedXml(lnaddress), 'show-guid'));
      byKey('boost-confirm-feed')!.click();
      await settle();
      expect(await app.tipFeeds.get(FEED_URL)).toMatchObject({ finalUrl: FEED_URL, feedGuid: 'show-guid' });
    });

    const changes: [string, () => Promise<void>, string, string][] = [
      ['another host', async () => { finalUrl = B; }, feedXml(bob), 'b.example.com'],
      ['the same address, another guid', async () => { await app.tipFeeds.confirm(FEED_URL, { finalUrl: FEED_URL, feedGuid: 'guid-a' }, await app.tipFeeds.get(FEED_URL)); }, withGuid(feedXml(bob), 'guid-b'), 'example.com'],
      ['confirmed without a guid, now read with one', async () => undefined, withGuid(feedXml(bob), 'guid-b'), 'example.com'],
    ];
    for (const [label, setup, xml, host] of changes) {
      it(`the feed has changed (${label}): the new host is shown and the owner asked again; nothing paid until they choose it`, async () => {
        wallet();
        await setup();
        await openSaved(episode(lnaddress), undefined, xml);
        expect(byKey('boost-feed')!.textContent).toBe(`This show’s feed has changed to ${host}, “Show”. Use the new feed for tips?`);
        noWayToPay();
        expect(text()).not.toContain('bob-b@pay.example.com');
        byKey('boost-confirm-feed')!.click();
        await settle();
        // Chosen explicitly: now it is the confirmed feed, and its recipient is offered.
        expect(await app.tipFeeds.get(FEED_URL)).toMatchObject({ finalUrl: finalUrl });
        expect(text()).toContain('bob-b@pay.example.com');
        expect(payCalls()).toEqual([]);
        finalUrl = FEED_URL;
      });
    }

    it('Cancel pays nothing and saves nothing (first time, and when the feed has changed)', async () => {
      for (const confirmed of [false, true]) {
        app.tipFeeds = new TipFeeds(memoryKV());
        if (confirmed) await app.tipFeeds.confirm(FEED_URL, { finalUrl: FEED_URL }, await app.tipFeeds.get(FEED_URL));
        finalUrl = confirmed ? B : FEED_URL;
        await openSaved(episode(lnaddress), undefined, feedXml(bob));
        const closed = vi.spyOn(app.router, 'closeDialog');
        byKey('boost-confirm-cancel')!.click();
        await settle();
        expect(closed).toHaveBeenCalled();
        expect((await app.tipFeeds.get(FEED_URL))?.finalUrl).toBe(confirmed ? FEED_URL : undefined);
        expect(payCalls()).toEqual([]);
        closed.mockRestore();
        await fresh();
      }
      finalUrl = FEED_URL;
    });

    it('a confirm that can’t be saved: “Couldn’t save that, nothing was paid”, and it stops there', async () => {
      wallet();
      app.tipFeeds = new TipFeeds(memoryKV());
      vi.spyOn(app.tipFeeds, 'confirm').mockRejectedValue(new Error('quota'));
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      byKey('boost-confirm-feed')!.click();
      await settle();
      expect(byKey('boost-not-saved')!.textContent).toBe('Couldn’t save that, nothing was paid.');
      noWayToPay();
      expect(text()).not.toContain('alice@pay.example.com');
      expect(await app.tipFeeds.get(FEED_URL)).toBeUndefined();
      expect(payCalls()).toEqual([]);
    });

    it('the reviewer’s conflicting copies: queued from A, the show’s saved copy and the subscription now B: it always asks first, showing B', async () => {
      wallet();
      app.tipFeeds = new TipFeeds(memoryKV()); // older versions’ pins and saved copies count for nothing
      const showB = { ...OPENED_SHOW, title: 'Show B', value: bob } as Show;
      finalUrl = B;
      await openSaved(episode(lnaddress), showB, withGuid(feedXml(bob), 'guid-b'));
      expect(byKey('boost-feed')!.textContent).toBe('Feed: b.example.com, “Show”');
      noWayToPay();
      expect(text()).not.toContain('bob-b@pay.example.com');
      expect(payCalls()).toEqual([]);
      finalUrl = FEED_URL;
    });

    it('a read that fails, needs repair, or is over the size limit: nothing offered, nothing saved; too big is never parsed', async () => {
      const cases: [string, () => void, string][] = [
        ['fails', () => { statuses['GET /api/payment-details'] = 502; }, feedXml(lnaddress)],
        ['needs repair (an undeclared prefix)', () => undefined, feedXml(lnaddress).replace(' xmlns:podcast="https://podcastindex.org/namespace/1.0"', '')],
        ['too big', () => undefined, feedXml(lnaddress).replace('</channel>', `<!--${'x'.repeat(5_000_001)}--></channel>`)],
      ];
      for (const [label, setup, xml] of cases) {
        app.tipFeeds = new TipFeeds(memoryKV());
        setup();
        const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
        await openSaved(episode(lnaddress), undefined, xml);
        expect([label, byKey('boost-confirm-feed')]).toEqual([label, null]);
        noWayToPay();
        expect(await app.tipFeeds.get(FEED_URL)).toBeUndefined();
        if (label === 'too big') {
          expect(text()).toContain('Its feed is too large to check here.');
          expect(parse.mock.calls.some(([source]) => (source as string).length > 5_000_000)).toBe(false);
        }
        parse.mockRestore();
        await fresh();
      }
    });

    it('one strict parse of the read serves both who the feed is and who gets paid', async () => {
      for (const confirmed of [true, false]) {
        if (!confirmed) app.tipFeeds = new TipFeeds(memoryKV());
        const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
        await open('boost');
        if (!confirmed) { byKey('boost-confirm-feed')!.click(); await settle(); }
        expect(byKey('boost-qr')).not.toBeNull();
        expect(parse.mock.calls.filter(([, type]) => type === 'application/xml')).toHaveLength(1);
        parse.mockRestore();
        await fresh();
      }
    });

    for (const action of ['qr', 'wallet', 'send'] as const) {
      it(`another feed confirmed meanwhile (another dialog): ${action} reads the feed afresh and asks again; nothing paid`, async () => {
        wallet();
        replies['POST /api/qr/invoice'] = () => INVOICE;
        replies['POST /api/boost/prepare'] = () => PREPARED;
        replies['POST /api/boost/cancel'] = () => ({ ok: true });
        replies['POST /api/boost/confirm'] = () => ({ paidSats: 1000, unknownSats: 0, budgetLeftSats: 0, outcomes: [] });
        await open('boost');
        if (action === 'send') { byKey('boost-wallet')!.click(); await settle(); expect(sendButton()).toBeDefined(); }
        const reads = asked.filter((k) => k === 'GET /api/payment-details').length;
        await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL));
        (action === 'qr' ? byKey('boost-qr')! : action === 'wallet' ? byKey('boost-wallet')! : sendButton()!).click();
        await settle();
        expect(asked.filter((k) => k === 'GET /api/payment-details').length).toBe(reads + 1);
        expect(byKey('boost-feed')!.textContent).toBe('This show’s feed has changed to example.com, “Show”. Use the new feed for tips?');
        noWayToPay();
        expect(asked).not.toContain('POST /api/boost/confirm');
        expect(asked).not.toContain('POST /api/qr/invoice');
        if (action === 'send') expect(asked).toContain('POST /api/boost/cancel');
        if (action === 'wallet') expect(asked).not.toContain('POST /api/boost/prepare');
      });
    }

    it('the reviewer’s queued-only restart: the show’s block was only on the show (not kept); Boost is on, and its own read decides', async () => {
      // Queued from a show never subscribed, whose recipients are given for the whole show.
      const kv = memoryKV();
      const showLevel = feedXml(undefined, lnaddress);
      replies['GET /api/fetch'] = () => ({ raw: showLevel });
      const before = new Library(kv);
      await before.load();
      const opened = await before.openShow(FEED_URL);
      before.addToQueue(opened.episodes[0]!);
      await before.flush();
      // A restart: only the queued copy is left, with no payment details of its own and no show.
      const after = new Library(kv);
      await after.load();
      const queued = after.queue[0]!;
      expect([queued.value, after.show(FEED_URL)]).toEqual([undefined, undefined]);
      const playing = { episode: app.player.episode, show: app.player.show };
      app.player.episode = queued;
      app.player.show = undefined;
      try {
        const np = mount(NowPlaying, { target: document.body });
        flushSync();
        expect(byKey('np-boost')!.hasAttribute('disabled')).toBe(false);
        byKey('np-boost')!.click();
        expect(app.router.dialogs.at(-1)!.dialog).toMatchObject({ kind: 'boost', episode: { id: queued.id } });
        await unmount(np);
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
        const info = mount(EpisodeDialog, { target: document.body, props: { dialog: { kind: 'episode', episode: queued } as never } });
        flushSync();
        expect(byKey('episode-boost')).not.toBeNull();
        await unmount(info);
      } finally { app.player.episode = playing.episode; app.player.show = playing.show; app.router.dialogs.length = 0; }
      document.body.innerHTML = '';
      // The dialog's own read: the first tip asks; then the show's block names who is paid.
      app.tipFeeds = new TipFeeds(memoryKV());
      const dialog = { kind: 'boost', episode: queued };
      replies['GET /api/payment-details'] = () => ({ raw: showLevel });
      app.router.openDialog(dialog as never);
      component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
      flushSync();
      await checked();
      byKey('boost-confirm-feed')!.click();
      await settle();
      expect(byKey('boost-qr')).not.toBeNull();
      expect(text()).toContain('alice@pay.example.com');
      await fresh();
      // A feed with no value block at all: says so, and offers no way to pay.
      replies['GET /api/payment-details'] = () => ({ raw: feedXml(undefined) });
      app.router.openDialog(dialog as never);
      component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
      flushSync();
      await checked();
      expect(byKey('boost-no-tips')!.textContent).toBe('This show doesn’t take tips.');
      noWayToPay();
    });

    it('a code asked for while another feed was confirmed (a stale reply) is not shown; the feed is read afresh', async () => {
      let release!: () => void;
      replies['POST /api/qr/invoice'] = () => new Promise((ok) => { release = () => ok(INVOICE); });
      await open('boost');
      byKey('boost-qr')!.click();
      await vi.waitFor(() => expect(release).toBeDefined());
      await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL)); // another dialog, meanwhile
      release();
      await settle();
      expect(qr()).toBeNull();
      expect(byKey('boost-code-notice')!.textContent).toContain('so that code isn’t shown');
      expect(byKey('boost-feed')!.textContent).toBe('This show’s feed has changed to example.com, “Show”. Use the new feed for tips?');
      noWayToPay();
    });

    it('a code on screen goes when the show’s confirmed feed changes, and it says why', async () => {
      replies['POST /api/qr/invoice'] = () => INVOICE;
      await open('boost');
      byKey('boost-qr')!.click();
      await settle();
      expect(qr()).not.toBeNull();
      await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL));
      await settle(1300); // the next tick
      expect(qr()).toBeNull();
      expect(byKey('boost-phone')!.textContent).toBe('Code hidden: the feed confirmed for this show’s tips changed. If you scanned it, check your phone before paying.');
      expect(byKey('boost-feed')).not.toBeNull(); // asked again
      noWayToPay();
    });

    it('a stale first-time prompt for A, after B was confirmed meanwhile: saves nothing over B, and shows the prompt as it is now', async () => {
      app.tipFeeds = new TipFeeds(memoryKV());
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      expect(byKey('boost-feed')!.textContent).toBe('Feed: example.com, “Show”');
      await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, undefined); // another dialog confirmed B
      byKey('boost-confirm-feed')!.click();
      await settle();
      expect(await app.tipFeeds.get(FEED_URL)).toMatchObject({ finalUrl: B });
      // Read afresh: A is now a change from B, and asked as one.
      expect(byKey('boost-feed')!.textContent).toBe('This show’s feed has changed to example.com, “Show”. Use the new feed for tips?');
      noWayToPay();
      expect(payCalls()).toEqual([]);
    });

    it('a Send that may have gone stays said during the fresh read and after it, even when the read finds no tips', async () => {
      wallet();
      replies['POST /api/boost/prepare'] = () => PREPARED;
      replies['POST /api/boost/confirm'] = () => ({ error: 'That did not work' });
      statuses['POST /api/boost/confirm'] = 502;
      await open('boost');
      byKey('boost-wallet')!.click();
      await settle();
      let answer!: () => void;
      replies['GET /api/payment-details'] = () => new Promise((ok) => { answer = () => ok({ raw: feedXml(undefined) }); }); // no value block now
      sendButton()!.click();
      await vi.waitFor(() => expect(answer).toBeDefined());
      flushSync();
      const MAY = 'This may have gone through: check your wallet before trying again.';
      expect(text()).toContain('Checking payment details');
      expect(byKey('boost-notice')!.textContent).toBe(MAY);
      answer();
      await settle();
      expect(byKey('boost-no-tips')!.textContent).toBe('This show doesn’t take tips.');
      expect(byKey('boost-notice')!.textContent).toBe(MAY);
    });

    it('the wallet’s “may have gone through” keeps its own line: a later code taken away never replaces it', async () => {
      wallet();
      replies['POST /api/boost/prepare'] = () => PREPARED;
      replies['POST /api/boost/confirm'] = () => ({ error: 'That did not work' });
      statuses['POST /api/boost/confirm'] = 502;
      replies['POST /api/qr/invoice'] = () => INVOICE;
      await open('boost');
      byKey('boost-wallet')!.click();
      await settle();
      sendButton()!.click();
      await settle(); // the fresh read finds the same, tippable feed
      byKey('boost-qr')!.click();
      await settle();
      expect(qr()).not.toBeNull();
      await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL));
      await settle(1300);
      expect(qr()).toBeNull();
      expect(byKey('boost-notice')!.textContent).toBe('This may have gone through: check your wallet before trying again.');
      expect(byKey('boost-phone')!.textContent).toContain('Code hidden');
    });

    it('the saved tip feed can’t be read while a code is shown: the code goes, and it says it couldn’t check (not that the feed changed)', async () => {
      wallet();
      replies['POST /api/qr/invoice'] = () => INVOICE;
      replies['POST /api/boost/prepare'] = () => PREPARED;
      await open('boost');
      byKey('boost-qr')!.click();
      await settle();
      expect(qr()).not.toBeNull();
      const reads = asked.filter((k) => k === 'GET /api/payment-details').length;
      vi.spyOn(app.tipFeeds, 'get').mockRejectedValue(new Error('storage'));
      await settle(1300);
      expect(qr()).toBeNull();
      // It was on screen, so the phone may have it: never just "try again".
      expect(byKey('boost-phone')!.textContent).toBe('Code hidden because Sofa couldn’t check the saved tip feed. If you scanned it, check your phone before making another code.');
      expect(text()).not.toMatch(/changed|try again/i);
      expect(asked.filter((k) => k === 'GET /api/payment-details').length).toBe(reads); // no re-read: nothing is known to have changed
      // Storage back: the warning stays, even after a later check succeeds (here, before the wallet's review).
      vi.mocked(app.tipFeeds.get).mockRestore();
      byKey('boost-wallet')!.click();
      await settle();
      expect(sendButton()).toBeDefined();
      expect(byKey('boost-phone')!.textContent).toContain('check your phone before making another code');
    });

    describe('once a code has been hidden, the phone warning stays (the reviewer’s cases, QR only)', () => {
      const PHONE = 'Code hidden because Sofa couldn’t check the saved tip feed. If you scanned it, check your phone before making another code.';
      async function hiddenByStorage() {
        let reply: () => unknown = () => INVOICE;
        replies['POST /api/qr/invoice'] = () => reply();
        await open('boost');
        byKey('boost-qr')!.click();
        await settle();
        expect(qr()).not.toBeNull();
        const get = vi.spyOn(app.tipFeeds, 'get').mockRejectedValue(new Error('storage'));
        await settle(1300);
        expect(qr()).toBeNull();
        expect(byKey('boost-phone')!.textContent).toBe(PHONE);
        return { get, later: (f: () => unknown) => { reply = f; } };
      }

      it('storage stays unavailable: Show QR code again asks for nothing, and no “try again” beside the warning', async () => {
        await hiddenByStorage();
        const invoices = asked.filter((k) => k === 'POST /api/qr/invoice').length;
        byKey('boost-qr')!.click();
        await settle();
        expect(asked.filter((k) => k === 'POST /api/qr/invoice').length).toBe(invoices);
        expect(text()).toContain('Couldn’t check the saved tip feed.');
        expect(text()).not.toMatch(/try again/i);
        expect(byKey('boost-phone')!.textContent).toBe(PHONE);
      });

      it('sticky: a later code shown, then hidden for another reason, never replaces or clears the first warning', async () => {
        const { get } = await hiddenByStorage();
        get.mockRestore();
        byKey('boost-qr')!.click();
        await settle();
        expect(qr()).not.toBeNull(); // a second code, on screen
        expect(byKey('boost-phone')!.textContent).toBe(PHONE);
        await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL));
        await settle(1300);
        expect(qr()).toBeNull();
        expect(byKey('boost-phone')!.textContent).toBe(PHONE);
        expect(byKey('boost-code-notice')!.textContent).toBe('The feed confirmed for this show’s tips changed.');
      });

      const failures: [string, (later: (f: () => unknown) => void) => void, string][] = [
        ['too little time left', (later) => later(() => ({ ...INVOICE, id: 'q2', showForMs: 500, expiresInMs: 500 })), 'That code had too little time left.'],
        ['a server refusal', (later) => { later(() => ({ error: 'That code had too little time left. Make a new one.' })); statuses['POST /api/qr/invoice'] = 400; }, 'That code had too little time left.'],
        ['a recipient mismatch', (later) => later(() => ({ ...INVOICE, id: 'q2', address: 'mallory@pay.example.com' })), 'That code was for someone other than the one shown.'],
      ];
      for (const [label, setup, reason] of failures) {
        it(`with the warning up, ${label} keeps its reason but gives no retry advice`, async () => {
          const { get, later } = await hiddenByStorage();
          get.mockRestore();
          setup(later);
          byKey('boost-qr')!.click();
          await settle();
          expect(qr()).toBeNull();
          expect(document.querySelector('.err')!.textContent).toBe(reason);
          expect(text()).not.toMatch(/try again|make a new/i);
          expect(byKey('boost-phone')!.textContent).toBe(PHONE);
        });
      }

      describe('hidden because the confirmed feed changed (the reviewer’s replays)', () => {
        async function hiddenByChange() {
          replies['POST /api/qr/invoice'] = () => INVOICE;
          await open('boost');
          byKey('boost-qr')!.click();
          await settle();
          expect(qr()).not.toBeNull();
          return async () => {
            await app.tipFeeds.confirm(FEED_URL, { finalUrl: B }, await app.tipFeeds.get(FEED_URL));
            await settle(1300);
            expect(qr()).toBeNull();
            expect(byKey('boost-phone')!.textContent).toContain('check your phone');
          };
        }

        it('the feed reread fails: no “try again”, and the button says “Check feed again”', async () => {
          const change = await hiddenByChange();
          statuses['GET /api/payment-details'] = 502;
          await change();
          await settle();
          expect(byKey('boost-failed')!.textContent).toBe('Couldn’t check this episode’s payment details.');
          expect(byKey('boost-recheck')!.textContent).toBe('Check feed again');
          expect(text()).not.toMatch(/try again/i);
          expect(asked.filter((k) => k === 'POST /api/qr/invoice').length).toBe(1);
        });

        it('the new confirmation can’t be saved: “Couldn’t save the new tip feed.”, never “nothing was paid”', async () => {
          const change = await hiddenByChange();
          await change();
          await settle();
          vi.spyOn(app.tipFeeds, 'confirm').mockRejectedValue(new Error('quota'));
          byKey('boost-confirm-feed')!.click();
          await settle();
          expect(byKey('boost-not-saved')!.textContent).toBe('Couldn’t save the new tip feed.');
          expect(byKey('boost-recheck')!.textContent).toBe('Check feed again');
          expect(text()).not.toMatch(/nothing was paid|try again/i);
          expect(asked.filter((k) => k === 'POST /api/qr/invoice').length).toBe(1);
        });
      });

      it('storage back briefly: a second code is asked for, withheld when storage fails as it arrives; the warning stays, no “try again”', async () => {
        const { get, later } = await hiddenByStorage();
        get.mockRestore();
        let release!: () => void;
        later(() => new Promise((ok) => { release = () => ok({ ...INVOICE, id: 'q2' }); }));
        byKey('boost-qr')!.click();
        await vi.waitFor(() => expect(release).toBeDefined());
        vi.spyOn(app.tipFeeds, 'get').mockRejectedValue(new Error('storage'));
        release();
        await settle();
        expect(qr()).toBeNull(); // invoice 2 withheld
        expect(byKey('boost-phone')!.textContent).toBe(PHONE); // invoice 1 may still be on the phone
        expect(byKey('boost-code-notice')!.textContent).toBe('Couldn’t check the saved tip feed.');
        expect(text()).not.toMatch(/try again/i);
      });
    });

    it('a passing “couldn’t check” (a code not yet shown) goes once a later check succeeds: never beside “Sent”', async () => {
      wallet();
      let release!: () => void;
      replies['POST /api/qr/invoice'] = () => new Promise((ok) => { release = () => ok(INVOICE); });
      replies['POST /api/boost/prepare'] = () => PREPARED;
      replies['POST /api/boost/confirm'] = () => ({ paidSats: 1000, unknownSats: 0, budgetLeftSats: 0, outcomes: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 1000, status: 'paid', note: '' }] });
      await open('boost');
      byKey('boost-qr')!.click();
      await vi.waitFor(() => expect(release).toBeDefined());
      const get = vi.spyOn(app.tipFeeds, 'get').mockRejectedValue(new Error('storage'));
      release();
      await settle();
      expect(qr()).toBeNull();
      expect(byKey('boost-code-notice')!.textContent).toBe('Couldn’t check the saved tip feed, try again.');
      get.mockRestore();
      byKey('boost-wallet')!.click();
      await settle();
      sendButton()!.click();
      await settle();
      expect(text()).toContain('Sent 1,000 sats');
      expect(byKey('boost-code-notice')).toBeNull();
      expect(text()).not.toContain('Couldn’t check the saved tip feed');
    });

    it('the saved tip feed can’t be read before a payment action: nothing asked for, “try again”, no claim of a change', async () => {
      wallet();
      await open('boost');
      vi.spyOn(app.tipFeeds, 'get').mockRejectedValue(new Error('storage'));
      for (const key of ['boost-qr', 'boost-wallet']) {
        byKey(key)!.click();
        await settle();
        expect(text()).toContain('Couldn’t check the saved tip feed, try again.');
        expect(text()).not.toMatch(/changed/);
      }
      expect(payCalls()).toEqual([]);
    });

    it('on the real storage adapter (IndexedDB): first use, confirm, then a code is asked for; and the wallet’s review', async () => {
      const { idbKV } = await vi.importActual<typeof import('../src/lib/kv.ts')>('../src/lib/kv.ts');
      for (const mode of ['qr', 'wallet'] as const) {
        if (mode === 'wallet') wallet();
        replies['POST /api/qr/invoice'] = () => INVOICE;
        replies['POST /api/boost/prepare'] = () => PREPARED;
        app.tipFeeds = new TipFeeds(idbKV(`dialog-${mode}`));
        await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
        expect(byKey('boost-feed')!.textContent).toBe('Feed: example.com, “Show”');
        byKey('boost-confirm-feed')!.click();
        await settle(50);
        expect(await app.tipFeeds.get(FEED_URL)).toMatchObject({ finalUrl: FEED_URL });
        byKey(mode === 'qr' ? 'boost-qr' : 'boost-wallet')!.click();
        await settle(50);
        if (mode === 'qr') { expect(asked).toContain('POST /api/qr/invoice'); expect(qr()).not.toBeNull(); }
        else { expect(asked).toContain('POST /api/boost/prepare'); expect(sendButton()).toBeDefined(); }
        expect(byKey('boost-feed')).toBeNull(); // not asked again
        await fresh();
        asked.length = 0;
      }
    });

    it('a send error goes back to a fresh read, never to the old choices: a feed changed meanwhile is asked about first', async () => {
      wallet();
      replies['POST /api/boost/prepare'] = () => PREPARED;
      replies['POST /api/boost/confirm'] = () => ({ error: 'That did not work' });
      statuses['POST /api/boost/confirm'] = 502;
      await open('boost');
      byKey('boost-wallet')!.click();
      await settle();
      const reads = asked.filter((k) => k === 'GET /api/payment-details').length;
      finalUrl = B; // the feed now leads elsewhere
      sendButton()!.click();
      await settle();
      expect(asked.filter((k) => k === 'GET /api/payment-details').length).toBe(reads + 1);
      expect(byKey('boost-notice')!.textContent).toBe('This may have gone through: check your wallet before trying again.');
      expect(byKey('boost-feed')!.textContent).toBe('This show’s feed has changed to b.example.com, “Show”. Use the new feed for tips?');
      noWayToPay();
      finalUrl = FEED_URL;
    });
  });

  describe('the Nostr note', () => {
    const PREPARED = { confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 700, type: 'lnaddress' }, { name: 'Bob', address: 'bob@pay.example.com', sats: 300, type: 'lnaddress' }], budgetLeftSats: 5000 };
    const paid = (paidSats: number) => () => ({ paidSats, unknownSats: 0, budgetLeftSats: 4000, outcomes: [
      { name: 'Alice', address: 'alice@pay.example.com', sats: 700, status: 'paid', note: '' },
      { name: 'Bob', address: 'bob@pay.example.com', sats: 300, status: paidSats === 1000 ? 'paid' : 'unpaid', note: paidSats === 1000 ? '' : 'Not paid' },
    ] });
    const SHOW = { ...OPENED_SHOW, title: 'The Show' } as Show;

    async function reviewWithNote() {
      app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
      app.nostrPaired = true;
      app.nostrApproved = true;
      replies['POST /api/boost/prepare'] = () => PREPARED;
      const publish = vi.spyOn(app.nostr, 'publish').mockResolvedValue({ event: {} as never, result: { ok: ['r'], failed: [] } });
      await openSaved(episode(lnaddress), SHOW, feedXml(lnaddress));
      [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Also post on Nostr'))!.click();
      flushSync();
      byKey('boost-wallet')!.click();
      await settle();
      return publish;
    }
    const sendButton = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Send'))!;
    afterEach(() => { app.nostrPaired = false; app.nostrApproved = false; });

    it('is shown, exactly, before Send; what is posted is that text and nothing else', async () => {
      const built = vi.spyOn(app, 'boostTemplate');
      const publish = await reviewWithNote();
      const shown = byKey('boost-note')!.textContent;
      expect(shown).toBe('Boosted a podcast episode with 1,000 sats'); // no titles in posts, for now
      expect(sendButton().textContent).toContain('and post');
      expect(publish).not.toHaveBeenCalled();
      replies['POST /api/boost/confirm'] = paid(1000);
      sendButton().click();
      await settle();
      expect(publish).toHaveBeenCalledTimes(1);
      const posted = publish.mock.calls[0]![0];
      expect(posted.content).toBe(shown);
      // The very note built for the review, not one made again after paying.
      expect(built).toHaveBeenCalledTimes(1);
      expect(posted).toBe(built.mock.results[0]!.value);
      expect(posted.tags).toEqual([]);
      expect(JSON.stringify(posted)).not.toContain(FEED_URL);
    });

    it('if not all of it was paid, the note shown isn’t true: nothing is posted', async () => {
      const publish = await reviewWithNote();
      replies['POST /api/boost/confirm'] = paid(700);
      sendButton().click();
      await settle();
      expect(publish).not.toHaveBeenCalled();
      expect(text()).toContain('Not posted to Nostr');
    });
  });

  it('after Send, what may have gone is said plainly, never “nothing was sent”', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 700, type: 'lnaddress' }, { name: 'Bob', address: 'bob@pay.example.com', sats: 300, type: 'lnaddress' }], budgetLeftSats: 1000 });
    replies['POST /api/boost/confirm'] = () => ({ paidSats: 0, unknownSats: 700, budgetLeftSats: 0, outcomes: [
      { name: 'Alice', address: 'alice@pay.example.com', sats: 700, status: 'unknown', note: 'Not sure this went through: check your wallet before trying again' },
      { name: 'Bob', address: 'bob@pay.example.com', sats: 300, status: 'unpaid', note: 'Not paid: not enough in the wallet' },
    ] });
    await open('boost');
    byKey('boost-wallet')!.click();
    await settle();
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Send'))!.click();
    await settle();
    expect(text()).toContain('Not sure all of it went through: check your wallet before trying again.');
    expect(text()).toContain('Not paid: not enough in the wallet');
    expect(text()).not.toMatch(/Nothing was sent/i);
  });

  it('a Send that fails part-way (the server gone) is not called “not sent”', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 1000, type: 'lnaddress' }], budgetLeftSats: 1000 });
    replies['POST /api/boost/confirm'] = () => ({ error: 'That did not work' });
    statuses['POST /api/boost/confirm'] = 502;
    await open('boost');
    byKey('boost-wallet')!.click();
    await settle();
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith('Send'))!.click();
    await settle();
    expect(byKey('boost-notice')!.textContent).toBe('This may have gone through: check your wallet before trying again.');
  });
});

describe('add wallet', () => {
  const opened = () => ({ ok: true, url: 'http://192.168.1.20:8766/pair/0123456789abcdef0123456789abcdef', expiresAt: Date.now() + 300_000, session: 's1' });
  /** The session each renewal asked about. */
  const renewedFor: unknown[] = [];
  beforeEach(() => { renewedFor.length = 0; replies['DELETE /api/wallet/pairing'] = () => NOT_ADDED; });
  const renewing = (reply: () => unknown) => (init?: RequestInit) => { renewedFor.push(JSON.parse(String(init?.body)).session); return reply(); };

  it('shows the phone page’s code, and closes that page when the dialog is left', async () => {
    replies['POST /api/wallet/pairing'] = opened;
    replies['DELETE /api/wallet/pairing'] = () => NOT_ADDED;
    await open('add-wallet');
    await settle();
    expect(qr()).not.toBeNull();
    expect(text()).toContain('/pair/');
    app.router.leaving();
    flushSync();
    expect(qr()).toBeNull();
    expect(asked).toContain('DELETE /api/wallet/pairing');
  });

  it('closes itself once the phone has added the wallet', async () => {
    replies['POST /api/wallet/pairing'] = opened;
    replies['DELETE /api/wallet/pairing'] = () => NOT_ADDED;
    const close = vi.spyOn(app.router, 'closeDialog').mockImplementation(() => undefined);
    await open('add-wallet');
    await settle();
    replies['POST /api/wallet/pairing/renew'] = () => ({ ...NOT_ADDED, configured: true, walletLabel: 'abcd…', keptIn: 'keyring' });
    await settle(1200);
    expect(close).toHaveBeenCalled();
    expect(app.wallet.configured).toBe(true);
    expect(app.toasts.map((t) => t.text)).toContain('Wallet added (abcd…)');
    expect(asked).toContain('DELETE /api/wallet/pairing');
    expect(asked).toContain('POST /api/wallet/pairing/renew'); // the screen keeps the phone's page alive while it is there
  });

  it('renews and closes only its own session, and offers a new code as soon as the server says the page is gone', async () => {
    replies['POST /api/wallet/pairing'] = opened;
    replies['POST /api/wallet/pairing/renew'] = renewing(() => ({ ...NOT_ADDED, pairing: true }));
    const closed: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => { if (init?.method === 'DELETE') closed.push(path); return realFetch(path, init); });
    await open('add-wallet');
    await settle(1100);
    expect(renewedFor).toEqual(['s1']);
    expect(qr()).not.toBeNull();
    // The lease ran out on the server (a stall, say): minutes still on the clock, but the page has gone.
    replies['POST /api/wallet/pairing/renew'] = renewing(() => ({ ...NOT_ADDED, pairing: false }));
    await settle(1100);
    expect(qr()).toBeNull();
    expect(text()).toContain('That code has stopped working');
    expect(byKey('aw-again')).not.toBeNull();
    app.router.leaving();
    flushSync();
    vi.stubGlobal('fetch', realFetch);
    expect(closed).toEqual(['/api/wallet/pairing?session=s1']);
  });

  /** The lease runs out with renewals failing; then the server answers the status check with `status` (or not at all). */
  async function leaseRunsOut(status: (() => unknown) | null, code = 200, closeCode = 200) {
    replies['POST /api/wallet/pairing'] = opened;
    if (closeCode !== 200) statuses['DELETE /api/wallet/pairing'] = closeCode;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    try {
      await open('add-wallet');
      await vi.advanceTimersByTimeAsync(50);
      flushSync();
      expect(qr()).not.toBeNull();
      statuses['POST /api/wallet/pairing/renew'] = 502; // the server restarted, say: renewals fail
      await vi.advanceTimersByTimeAsync(4000);
      flushSync();
      expect(qr()).not.toBeNull(); // within the lease
      if (status) replies['GET /api/wallet'] = status; else delete replies['GET /api/wallet'];
      if (code !== 200) statuses['GET /api/wallet'] = code;
      await vi.advanceTimersByTimeAsync(2500);
      flushSync();
      expect(qr()).toBeNull();
    } finally { vi.useRealTimers(); }
  }

  it('the lease runs out: the server is asked what happened; nothing added says so, and offers a new code', async () => {
    await leaseRunsOut(() => NOT_ADDED);
    expect(text()).toMatch(/That code has stopped working\.\s+Nothing was added\./);
    expect(byKey('aw-again')).not.toBeNull();
    // That session is closed first, then the status is read: nothing can be added after the answer.
    const closedAt = asked.lastIndexOf('DELETE /api/wallet/pairing');
    expect(closedAt).toBeGreaterThan(-1);
    expect(asked.lastIndexOf('GET /api/wallet')).toBeGreaterThan(closedAt);
  });

  it('a code that has gone never comes back (the clock set back while a renewal is under way): only New code shows one', async () => {
    let session = 0;
    replies['POST /api/wallet/pairing'] = () => ({ ...opened(), session: `s${++session}` });
    let answer: (v: unknown) => void = () => undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    try {
      await open('add-wallet');
      await vi.advanceTimersByTimeAsync(50);
      flushSync();
      expect(qr()).not.toBeNull();
      replies['POST /api/wallet/pairing/renew'] = () => new Promise((ok) => { answer = ok; }); // a renewal that is slow to answer
      await vi.advanceTimersByTimeAsync(1000);
      vi.setSystemTime(Date.now() + 301_000); // the clock stepped past the code's expiry
      await vi.advanceTimersByTimeAsync(1000);
      flushSync();
      expect(qr()).toBeNull();
      vi.setSystemTime(Date.now() - 301_000); // and set right again, before the renewal answers
      await vi.advanceTimersByTimeAsync(1000);
      flushSync();
      expect(qr()).toBeNull();
      answer({ ...NOT_ADDED, pairing: true });
      await vi.advanceTimersByTimeAsync(1000);
      flushSync();
      expect(qr()).toBeNull();
      expect(text()).toContain('Nothing was added.');
      replies['POST /api/wallet/pairing/renew'] = () => ({ ...NOT_ADDED, pairing: true });
      byKey('aw-again')!.click();
      await vi.advanceTimersByTimeAsync(50);
      flushSync();
      expect(qr()).not.toBeNull(); // a new session
      expect(session).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('the lease runs out and the session can’t be closed: it doesn’t guess (and doesn’t ask the status)', async () => {
    let statusAsked = 0;
    await leaseRunsOut(() => { statusAsked++; return NOT_ADDED; }, 200, 502);
    expect(text()).toContain('Couldn’t confirm whether the wallet was added.');
    expect(text()).not.toContain('Nothing was added');
    expect(statusAsked).toBe(0);
  });

  it('the lease runs out but the wallet was added just in time: it says so', async () => {
    const close = vi.spyOn(app.router, 'closeDialog').mockImplementation(() => undefined);
    await leaseRunsOut(() => ({ ...NOT_ADDED, configured: true, walletLabel: 'abcd…', keptIn: 'keyring' }));
    expect(app.toasts.map((t) => t.text)).toContain('Wallet added (abcd…)');
    expect(close).toHaveBeenCalled();
    expect(text()).not.toContain('Nothing was added');
  });

  it('the lease runs out and the server can’t be asked: it doesn’t guess', async () => {
    await leaseRunsOut(() => ({ error: 'down' }), 502);
    expect(text()).toContain('Couldn’t confirm whether the wallet was added.');
    expect(text()).not.toContain('Nothing was added');
  });

  it('says when the code has expired (after asking the server), and offers a new one', async () => {
    replies['POST /api/wallet/pairing'] = () => ({ ...opened(), expiresAt: Date.now() + 500 });
    await open('add-wallet');
    await settle(1300);
    expect(qr()).toBeNull();
    expect(text()).toMatch(/That code has expired\.\s+Nothing was added\./);
    expect(byKey('aw-again')).not.toBeNull();
  });
});

describe('payments that may or may not have gone', () => {
  const ITEM = { id: 'u1', name: 'Alice', address: 'alice@pay.example.com', account: null, sats: 700, title: 'A Show: One', ref: 'ab'.repeat(32), minutesAgo: 5 };

  it('are shown first when Boost opens, and only the owner’s choice settles them', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…', spentSats: 700, unresolved: [ITEM] };
    replies['GET /api/wallet'] = () => app.wallet;
    const resolved: unknown[] = [];
    replies['POST /api/boost/resolve'] = (init) => { resolved.push(JSON.parse(String(init?.body))); return { ...app.wallet, spentSats: 0, unresolved: [] }; };
    await open('boost');
    await settle();
    expect(text()).toContain('Not sure this payment from your wallet went through');
    expect(text()).toContain('Alice');
    expect(document.querySelector('[data-autofocus]')?.getAttribute('data-key')).toBe('ur-later'); // the safe choice is where focus lands
    // Decide later: still counted, nothing sent.
    byKey('ur-later')!.click();
    flushSync();
    expect(byKey('boost-wallet')).not.toBeNull();
    expect(resolved).toEqual([]);
    // Reopened: shown again.
    await unmount(component!);
    await open('boost');
    await settle();
    byKey('ur-not-u1')!.click();
    await settle();
    expect(resolved).toEqual([{ id: 'u1', wentThrough: false }]);
    expect(byKey('boost-wallet')).not.toBeNull();
  });
});

describe('boosts from the wallet: what came before', () => {
  const ON = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…', keptIn: 'file' as const };

  it('a boost of this episode in the last 24 hours (or one being sent) is shown before a fresh Send', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [{ active: false, minutesAgo: 3, totalSats: 1000, paidSats: 700, unknownSats: 300, unpaidSats: 0 }] });
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 1000, type: 'lnaddress' }], budgetLeftSats: 1000,
      recent: [{ active: false, minutesAgo: 3, totalSats: 1000, paidSats: 700, unknownSats: 300, unpaidSats: 0 }] });
    await open('boost');
    await settle();
    expect(text()).toContain('You boosted this episode 3 min ago: 700 sats sent, 300 sats not sure.');
    byKey('boost-wallet')!.click();
    await settle();
    expect(byKey('boost-recent')!.textContent).toContain('You boosted this episode 3 min ago');
    expect(document.querySelector('[data-autofocus]')?.textContent).toBe('Back'); // OK alone still never sends
  });

  it('one being sent right now is said plainly', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [{ active: true, minutesAgo: 0, totalSats: 500, paidSats: 0, unknownSats: 500, unpaidSats: 0 }] });
    await open('boost');
    await settle();
    expect(text()).toContain('A boost of 500 sats to this episode is being sent now.');
  });

  const NODE = `02${'a'.repeat(64)}`;
  const HOST: ValueBlock = { type: 'lightning', method: 'lnaddress', format: VALUE_FORMAT, recipients: [{ name: 'Host', type: 'lnaddress', address: 'host@pay.example.com', split: 100, fee: false }] };
  /** The reviewer's guest: its own node, with a routing key but no account value (can't be paid as written). */
  const GUEST = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;
  const showOf = (value?: ValueBlock) => ({ ...OPENED_SHOW, value }) as Show;
  /** No way to pay offered, and nothing asked for. */
  const nothingOffered = () => {
    expect(byKey('boost-wallet')).toBeNull();
    expect(byKey('boost-qr')).toBeNull();
    expect(asked).not.toContain('POST /api/boost/prepare');
    expect(asked).not.toContain('POST /api/qr/invoice');
  };

  it('saved payment details are never used: the wallet pays from the feed read again when Boost opens', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    const sent: unknown[] = [];
    replies['POST /api/boost/prepare'] = (init) => { sent.push(JSON.parse(String(init?.body)).value); return { confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Host', address: NODE, sats: 1000, type: 'node', account: 'acct' }], budgetLeftSats: 1000 }; };
    // Saved before routing records were kept: the account was lost, and there is no format.
    const old: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: NODE, split: 100, fee: false }] };
    await openSaved(episode(old), undefined, feedXml(`<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Host" type="node" address="${NODE}" customKey="696969" customValue="acct" split="100"/></podcast:value>`));
    expect(asked).toContain('GET /api/payment-details');
    byKey('boost-wallet')!.click();
    await settle(50);
    expect(sent).toEqual([expect.objectContaining({ format: VALUE_FORMAT, recipients: [expect.objectContaining({ customKey: '696969', customValue: 'acct' })] })]);
    expect(text()).toContain('account acct');
  });

  it('while the feed is read again it says so, and offers no way to pay', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    let answer: (v: unknown) => void = () => undefined;
    replies['GET /api/payment-details'] = () => new Promise((ok) => { answer = ok; });
    const dialog = { kind: 'boost', episode: episode(lnaddress), show: OPENED_SHOW };
    app.router.openDialog(dialog as never);
    component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
    flushSync();
    await settle();
    expect(text()).toContain('Checking payment details…');
    nothingOffered();
    answer({ raw: feedXml(lnaddress) });
    await checked();
    expect(byKey('boost-qr')).not.toBeNull();
  });

  it('the feed can’t be read: no way to pay, “Try again” reads it again', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    statuses['GET /api/payment-details'] = 502; // the feed's server is down
    await openSaved(episode(lnaddress), undefined, '');
    expect(text()).toContain('Couldn’t check this episode’s payment details. Try again.');
    nothingOffered();
    delete statuses['GET /api/payment-details'];
    replies['GET /api/payment-details'] = () => ({ raw: feedXml(lnaddress) });
    byKey('boost-recheck')!.click();
    await checked();
    expect(text()).toContain('Boost to Alice (alice@pay.example.com)');
  });

  it('who to pay is read only through the payment-details route (https only), never the general feed proxy', async () => {
    app.wallet = ON;
    await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
    expect(asked).toContain('GET /api/payment-details');
    expect(asked).not.toContain('GET /api/fetch');
  });

  it('an entity XML doesn’t know in the show title (not well-formed XML): no way to pay, even with the guest’s block there', async () => {
    app.wallet = ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    for (const guest of [GUEST, `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="100"/></podcast:value>`]) {
      await openSaved(episode(undefined), showOf(HOST), feedXml(guest, HOST).replace('<title>Show</title>', '<title>Tom&nbsp;Jerry</title>'));
      expect(text()).toContain('Couldn’t check this episode’s payment details. Try again.');
      expect(text()).not.toContain('host@pay.example.com');
      nothingOffered();
      await unmount(component!);
      component = null;
    }
  });

  // The reviewer's two HIGH cases: an opened episode can only pay the one item whose guid AND
  // audio address are its own, whatever the library thinks of it now.
  it('HIGH: an episode known by its audio address can’t borrow a replacement’s URL-shaped guid (both modes offered nothing)', async () => {
    app.wallet = ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    const URL_GUID = 'https://example.com/7.mp3';
    // Opened: a guid-less episode, so its saved id is its audio address.
    const saved = { ...episode(lnaddress), guid: URL_GUID, id: `https://example.com/feed\u0001${URL_GUID}`, enclosure: { url: URL_GUID, type: 'audio/mpeg', length: 1 } };
    // Now: a replacement with that address as its explicit guid, another audio file, someone else to pay.
    const now = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><item><title>Replacement</title><guid>${URL_GUID}</guid><enclosure url="https://example.com/8.mp3" type="audio/mpeg"/><podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Other" type="lnaddress" address="other@pay.example.com" split="100"/></podcast:value></item></channel></rss>`;
    await openSaved(saved, undefined, now);
    expect(text()).toContain('This episode can’t be tipped from here.');
    expect(text()).not.toContain('other@pay.example.com');
    nothingOffered();
  });

  it('HIGH: a guid the library read leniently (XHTML, GUID) can’t pick another item with that real guid', async () => {
    app.wallet = ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    for (const lenient of ['<h:guid xmlns:h="http://www.w3.org/1999/xhtml">e</h:guid>', '<GUID>e</GUID>']) {
      const xml = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>
        <item><title>One</title>${lenient}<enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item>
        <item><title>Other</title><guid>e</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg"/><podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Other" type="lnaddress" address="other@pay.example.com" split="100"/></podcast:value></item></channel></rss>`;
      await openSaved(episode(lnaddress), undefined, xml);
      expect(text()).toContain('This episode can’t be tipped from here.');
      expect(text()).not.toContain('other@pay.example.com');
      nothingOffered();
      await unmount(component!);
      component = null;
    }
  });

  it('the feed isn’t a feed (Try again), or hasn’t got this episode (can’t be tipped): no way to pay', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    await openSaved(episode(lnaddress), undefined, 'not a feed');
    expect(text()).toContain('Couldn’t check this episode’s payment details. Try again.');
    nothingOffered();
    await unmount(component!);
    component = null;
    await openSaved(episode(lnaddress), undefined, feedXml(lnaddress, '', 'another-episode'));
    expect(text()).toContain('This episode can’t be tipped from here.');
    nothingOffered();
  });

  // The reviewer's three cases: a guest episode's own block that can't be used must stop the boost.
  it('saved by an older version (no mark on the episode, the show’s block current): the feed read again stops it', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    // As an older parser saved it: the guest's block dropped, the show's kept (in this version's format).
    await openSaved(episode(undefined), showOf(HOST), feedXml(GUEST, HOST));
    expect(text()).toContain('This episode’s payment details can’t be used');
    expect(text()).not.toContain('host@pay.example.com');
    nothingOffered();
  });

  it('a guest block with method="keysend" and no type stops it too (in both ways to pay)', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    const untyped = `<podcast:value method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" split="100"/></podcast:value>`;
    await openSaved(episode(undefined), showOf(HOST), feedXml(untyped, HOST));
    expect(text()).toContain('This episode’s payment details can’t be used');
    nothingOffered();
  });

  it('both ways to pay, saved with a payable address: the feed read again finds the guest’s unusable block, and nothing is offered (not even the QR code)', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    replies['POST /api/qr/invoice'] = () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Host', address: 'host@pay.example.com', sats: 1000, expiresAt: Date.now() + 600_000, expiresInMs: 600_000, showForMs: 600_000, verifiable: false });
    await openSaved(episode(HOST), showOf(HOST), feedXml(GUEST, HOST));
    expect(text()).toContain('This episode’s payment details can’t be used');
    expect(text()).not.toContain('host@pay.example.com');
    nothingOffered();
  });

  it('the QR choice names the recipient from the feed read again, never the saved one, and a code for anyone else is not shown', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    // Saved: Alice. The feed now: Bob instead.
    const bob: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 60, fee: false }, { name: 'Host', type: 'node', address: NODE, split: 40, fee: false }] };
    await openSaved(episode(lnaddress), undefined, feedXml(xmlOf(bob)));
    expect(text()).toContain('Boost to Bob (bob@pay.example.com)');
    expect(text()).not.toContain('Alice');
    // A code that comes back for someone else than the one named is not shown.
    replies['POST /api/qr/invoice'] = () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Alice', address: 'alice@pay.example.com', sats: 1000, expiresAt: Date.now() + 600_000, expiresInMs: 600_000, showForMs: 600_000, verifiable: false });
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code was for someone other than the one shown');
  });

  it('unresolved splits are listed by recipient, with the account and the episode', async () => {
    app.wallet = { ...ON, unresolved: [{ id: 'a/1', name: 'Host', address: `02${'a'.repeat(64)}`, account: 'acct', sats: 300, title: 'A Show: One', ref: 'cd'.repeat(32), minutesAgo: 90 }] };
    replies['GET /api/wallet'] = () => app.wallet;
    await open('boost');
    await settle();
    expect(text()).toContain('Host');
    expect(text()).toContain('account acct');
    expect(text()).toContain('A Show: One');
    expect(text()).toMatch(/started \d\d:\d\d \(1 h ago\)/); // when, to find it in the wallet's history
    expect(text()).toContain(`Payment hash ${'cd'.repeat(32)}`); // and the hash the wallet lists it under
  });
});
