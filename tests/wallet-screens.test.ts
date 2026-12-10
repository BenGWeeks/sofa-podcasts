// The boost and add-wallet dialogs, mounted with payments unlocked (as the test build has them).
// The server is faked: no wallet, relay or Lightning address is contacted.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Show } from '../src/lib/types.ts';
import { VALUE_FORMAT, type ValueBlock } from '../src/lib/value.ts';
import { EPISODE_ID, FEED_URL, feedXml, xmlOf } from './value-feed.ts';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: true, AUTO_STATUS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

let replies: Record<string, (init?: RequestInit) => unknown> = {};
/** Replies with a status other than 200. */
let statuses: Record<string, number> = {};
/** Where the payment feed was finally read from (after redirects). */
let finalUrl = FEED_URL;
/** Where the library's own reads of a feed (/api/fetch) were finally read from. */
let libraryFinalUrl = FEED_URL;
/** The show as opened (its identity is pinned in the library: see beforeEach). */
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
  const headers = key === 'GET /api/payment-details' ? { 'x-final-url': finalUrl } : key === 'GET /api/fetch' ? { 'x-final-url': libraryFinalUrl } : undefined;
  return reply ? new Response(text, { status: statuses[key] ?? 200, headers }) : new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const WalletDialog = (await import('../src/ui/dialogs/WalletDialog.svelte')).default;

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [
  { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 70, fee: false },
  { name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 30, fee: false },
] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock | undefined) => ({ id: EPISODE_ID, showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value, feed: { finalUrl: FEED_URL } }) as Episode;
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

beforeEach(() => {
  document.body.innerHTML = '';
  asked.length = 0;
  app.toasts = [];
  app.wallet = { ...NOT_ADDED };
  // The wallet as the page has it (a test that sets app.wallet sets what the server says too).
  replies = { 'GET /api/wallet': () => app.wallet, 'POST /api/wallet/pairing/renew': () => ({ ...NOT_ADDED, pairing: true }) };
  statuses = {};
  finalUrl = FEED_URL;
  // The show's identity, pinned when it was first read: at the feed's own address.
  app.library.pins = { [FEED_URL]: { finalUrl: FEED_URL, firstSeen: 1 } };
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

  it('a subscription that now redirects to another show (same episode guid and audio): no way to pay', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    finalUrl = 'https://other.example.com/feed';
    await open('boost');
    // The dialog's own read found another feed: the show is marked moved, for good.
    expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
    expect(app.library.pin(FEED_URL)!.moved).toBe(true);
    expect(byKey('boost-qr')).toBeNull();
    expect(byKey('boost-wallet')).toBeNull();
    expect(text()).not.toContain('alice@pay.example.com');
  });

  it('the reviewer’s case: queued from show A, the subscription moves to B, a refresh, Boost from A’s details: refused, the show marked moved', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    const B = 'https://b.example.com/feed';
    // A show of its own (the library is shared by these tests): what is left of it touches no other test.
    const SUB = 'https://example.com/moving-feed';
    const withGuid = (xml: string, guid: string) => xml.replace('<title>Show</title>', `<title>Show</title><podcast:guid>${guid}</podcast:guid>`);
    replies['GET /api/fetch'] = () => ({ raw: withGuid(feedXml(lnaddress), 'guid-a') });
    try {
      const opened = await app.library.openShow(SUB);
      await app.library.subscribe(opened);
      const showA = app.library.show(SUB)!, fromA = app.library.episodes[SUB]![0]!;
      app.library.addToQueue(fromA);
      // The subscription now leads to B: the same episode (guid and audio), another recipient and guid.
      libraryFinalUrl = finalUrl = B;
      const bob = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Bob B', type: 'lnaddress', address: 'bob-b@pay.example.com', split: 100, fee: false }] } as ValueBlock;
      replies['GET /api/fetch'] = () => ({ raw: withGuid(feedXml(bob), 'guid-b') });
      await app.library.refreshAll();
      expect(app.library.pin(SUB)!.moved).toBe(true);
      // Boost from A's details: the episode and the show as they were opened.
      await openSaved(fromA, showA, withGuid(feedXml(bob), 'guid-b'));
      expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
      expect(byKey('boost-qr')).toBeNull();
      expect(byKey('boost-wallet')).toBeNull();
      expect(text()).not.toContain('bob-b@pay.example.com');
    } finally {
      await app.library.unsubscribe(SUB);
      app.library.removeFromQueue(`${SUB}\u0001e`);
      libraryFinalUrl = FEED_URL;
      finalUrl = FEED_URL;
    }
  });

  describe('a show with no feed address pinned: the owner confirms the feed, explicitly', () => {
    for (const [label, pins] of [['saved by an older version', { [FEED_URL]: { firstSeen: 1 } }], ['never read by the library', {}]] as const) {
      it(`${label}: confirm this dialog’s read, then the usual choices (nothing paid in that step)`, async () => {
        app.library.pins = { ...pins };
        await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
        expect(text()).toContain('Tips need this show’s feed confirmed.');
        expect(byKey('boost-feed')!.textContent).toBe('Feed: example.com, “Show”');
        expect(byKey('boost-qr')).toBeNull();
        expect(byKey('boost-wallet')).toBeNull();
        expect(app.library.pin(FEED_URL)?.finalUrl).toBeUndefined();
        const before = asked.length;
        byKey('boost-confirm-feed')!.click();
        flushSync();
        expect(app.library.pin(FEED_URL)).toMatchObject({ finalUrl: FEED_URL });
        // The usual choice, naming the recipient; nothing asked of the server in that step.
        expect(byKey('boost-qr')!.textContent).toContain('Show QR code');
        expect(text()).toContain('alice@pay.example.com');
        expect(asked.slice(before)).toEqual([]);
      });
    }

    it('the strict guid of that read is pinned with it', async () => {
      app.library.pins = { [FEED_URL]: { firstSeen: 1 } };
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress).replace('<title>Show</title>', '<title>Show</title><podcast:guid>show-guid</podcast:guid>'));
      byKey('boost-confirm-feed')!.click();
      flushSync();
      expect(app.library.pin(FEED_URL)).toMatchObject({ finalUrl: FEED_URL, feedGuid: 'show-guid' });
    });

    it('Cancel pins nothing', async () => {
      app.library.pins = { [FEED_URL]: { firstSeen: 1 } };
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      const closed = vi.spyOn(app.router, 'closeDialog');
      byKey('boost-confirm-cancel')!.click();
      flushSync();
      expect(closed).toHaveBeenCalled();
      expect(app.library.pin(FEED_URL)).toEqual({ firstSeen: 1 });
    });

    it('never offered for a moved show: it stays refused', async () => {
      for (const pin of [{ firstSeen: 1, moved: true as const }, { finalUrl: FEED_URL, firstSeen: 1, moved: true as const }]) {
        app.library.pins = { [FEED_URL]: pin };
        await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
        expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
        expect(byKey('boost-confirm-feed')).toBeNull();
        expect(app.library.pin(FEED_URL)).toEqual(pin);
        await unmount(component!);
        component = null;
        app.router.dialogs.length = 0;
      }
    });

    it('a read that fails, needs repair, or is over the size limit offers nothing and pins nothing', async () => {
      const cases: [string, () => void][] = [
        ['fails', () => { statuses['GET /api/payment-details'] = 502; }],
        ['needs repair (an undeclared prefix)', () => undefined],
        ['too big', () => undefined],
      ];
      for (const [label, setup] of cases) {
        app.library.pins = { [FEED_URL]: { firstSeen: 1 } };
        setup();
        const xml = label.startsWith('needs') ? feedXml(lnaddress).replace(' xmlns:podcast="https://podcastindex.org/namespace/1.0"', '')
          : label === 'too big' ? feedXml(lnaddress).replace('</channel>', `<!--${'x'.repeat(5_000_001)}--></channel>`) : feedXml(lnaddress);
        await openSaved(episode(lnaddress), undefined, xml);
        expect([label, byKey('boost-confirm-feed')]).toEqual([label, null]);
        expect(byKey('boost-qr')).toBeNull();
        expect(app.library.pin(FEED_URL)).toEqual({ firstSeen: 1 });
        await unmount(component!);
        component = null;
        app.router.dialogs.length = 0;
        statuses = {};
      }
    });
  });

  for (const mode of ['qr', 'wallet'] as const) {
    it(`moved while the dialog is open (${mode}): every way to pay goes, a code on screen too, and it says why`, async () => {
      if (mode === 'wallet') app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
      replies['POST /api/qr/invoice'] = () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Alice', address: 'alice@pay.example.com', sats: 1000, expiresAt: Date.now() + 300_000, expiresInMs: 300_000, showForMs: 300_000, verifiable: false });
      await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
      const button = byKey(mode === 'qr' ? 'boost-qr' : 'boost-wallet');
      expect(button).not.toBeNull();
      if (mode === 'qr') { button!.click(); await settle(); expect(byKey('boost-qr-done')).not.toBeNull(); }
      // A refresh elsewhere finds the subscription leads to another feed.
      app.library.observe(FEED_URL, { finalUrl: 'https://b.example.com/feed' });
      flushSync();
      expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
      expect(byKey('boost-qr')).toBeNull();
      expect(byKey('boost-wallet')).toBeNull();
      expect(byKey('boost-qr-done')).toBeNull(); // the code is gone
    });
  }

  it('a move seen only by the dialog’s own read is kept: the show stays moved when its address comes back', async () => {
    finalUrl = 'https://b.example.com/feed';
    await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
    expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
    expect(app.library.pin(FEED_URL)!.moved).toBe(true);
    await unmount(component!);
    component = null;
    finalUrl = FEED_URL;
    await openSaved(episode(lnaddress), undefined, feedXml(lnaddress));
    expect(text()).toContain('This show’s feed has moved, so tips are off for it.');
    expect(byKey('boost-qr')).toBeNull();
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
    expect(text()).toContain('Not sure this went through: check your wallet before trying again.');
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

  it('an unescaped & in the show title (not well-formed XML): no way to pay, even with the guest’s block there', async () => {
    app.wallet = ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    for (const guest of [GUEST, `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Guest" type="lnaddress" address="guest@pay.example.com" split="100"/></podcast:value>`]) {
      await openSaved(episode(undefined), showOf(HOST), feedXml(guest, HOST).replace('<title>Show</title>', '<title>Tom & Jerry</title>'));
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
