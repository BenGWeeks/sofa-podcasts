// The boost and add-wallet dialogs, mounted with payments unlocked (as the test build has them).
// The server is faked: no wallet, relay or Lightning address is contacted.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Show } from '../src/lib/types.ts';
import { VALUE_FORMAT, type ValueBlock } from '../src/lib/value.ts';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: true, AUTO_STATUS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

let replies: Record<string, (init?: RequestInit) => unknown> = {};
/** Replies with a status other than 200. */
let statuses: Record<string, number> = {};
const asked: string[] = [];
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  asked.push(key);
  const reply = replies[key];
  const body = reply ? await reply(init) : undefined;
  // { raw }: sent as it is (a feed's XML).
  const text = body && typeof body === 'object' && 'raw' in body ? String((body as { raw: string }).raw) : JSON.stringify(body);
  return reply ? new Response(text, { status: statuses[key] ?? 200 }) : new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const WalletDialog = (await import('../src/ui/dialogs/WalletDialog.svelte')).default;
const { parseFeed } = await import('../src/lib/feed/parse.ts');

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [
  { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 70, fee: false },
  { name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 30, fee: false },
] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', format: VALUE_FORMAT, recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock) => ({ id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value }) as Episode;
const NOT_ADDED = { configured: false, walletLabel: null, keptIn: null, enabled: false, dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 };

const settle = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const text = () => document.body.textContent ?? '';
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const qr = () => document.querySelector('svg[aria-label="QR code"]');
let component: Record<string, unknown> | null = null;

function open(kind: 'boost' | 'add-wallet', value = lnaddress) {
  const dialog = kind === 'boost' ? { kind, episode: episode(value), show: undefined as Show | undefined } : { kind };
  app.router.openDialog(dialog as never);
  component = kind === 'boost' ? mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } }) : mount(WalletDialog, { target: document.body });
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = '';
  asked.length = 0;
  app.toasts = [];
  app.wallet = { ...NOT_ADDED };
  replies = { 'GET /api/wallet': () => NOT_ADDED, 'POST /api/wallet/pairing/renew': () => ({ ...NOT_ADDED, pairing: true }) };
  statuses = {};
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
    open('boost');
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
    open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code had too little time left. Make a new one.');
    claimsNothing();
  });

  it('time spent on the way counts: an answer that took long is shown for less, or not at all', async () => {
    replies['POST /api/qr/invoice'] = () => new Promise((ok) => setTimeout(() => ok(invoice(1500)()), 1000));
    open('boost');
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
      open('boost');
      byKey('boost-qr')!.click();
      await tick(8000);
      expect(qr()).not.toBeNull();
      await tick(52_500);
      expect(qr()).toBeNull();
      expect(text()).toContain(HIDDEN);
      await tick(30_000); // well past the invoice's own expiry: still no claim
      claimsNothing();
    });

    it('the PC clock stepped forward two minutes, one second in (59 s still payable on the phone): hidden, no claim', async () => {
      replies['POST /api/qr/invoice'] = invoice(60_000);
      open('boost');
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
      open('boost');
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
      open('boost');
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
        open('boost');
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
      open('boost');
      byKey('boost-qr')!.click();
      await tick(598_000);
      await tick(10);
      expect(qr()).toBeNull();
      expect(text()).toContain('too little time left');
      claimsNothing();
    });

    it('the ten-minute cap holds on the wall clock too (a monotonic clock that runs slow)', async () => {
      replies['POST /api/qr/invoice'] = invoice(3600_000);
      open('boost');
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
    open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
    expect(text()).toContain('That code had too little time left. Make a new one.');
    claimsNothing();
  });

  it('the amount and message can’t change while the code is being made', async () => {
    let release!: () => void;
    replies['POST /api/qr/invoice'] = () => new Promise((ok) => { release = () => ok(invoice(600_000)()); });
    open('boost');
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
    open('boost');
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).toBeNull();
  });

  it('“Hide code” hides it and says to check the phone: it cancels nothing (a scanned code may still be paid)', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000, true);
    open('boost');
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

  it('is hidden at once on Back', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000);
    open('boost');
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
    open('boost');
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
    open('boost');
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
    open('boost');
    byKey('boost-qr')!.click();
    await settle(3200);
    expect(qr()).toBeNull();
    expect(text()).toContain('Paid. Thank you');
  });

  it('a wallet that is there but switched off: Open Settings opens Settings, not Add wallet', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: false, walletLabel: 'abcd…' };
    const tabs: unknown[] = [];
    const dialogs: unknown[] = [];
    open('boost', keysendOnly);
    vi.spyOn(app.router, 'closeDialog').mockImplementation((then?: () => void) => then?.());
    vi.spyOn(app.router, 'openTab').mockImplementation((t) => { tabs.push(t); });
    vi.spyOn(app.router, 'openDialog').mockImplementation((d) => { dialogs.push(d); });
    expect(byKey('boost-add-wallet')!.textContent).toBe('Open Settings');
    byKey('boost-add-wallet')!.click();
    expect(tabs).toEqual([{ name: 'settings' }]);
    expect(dialogs).toEqual([]);
  });

  it('a show with only keysend recipients needs a connected wallet, and points to Add wallet', async () => {
    open('boost', keysendOnly);
    expect(text()).toContain('This show needs a connected wallet');
    expect(byKey('boost-qr')).toBeNull();
    expect(byKey('boost-add-wallet')!.textContent).toBe('Add wallet');
  });

  it('with a wallet switched on, both: the code, or one press from the wallet (after a review)', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 700, type: 'lnaddress' }, { name: 'Bob', address: 'bob@pay.example.com', sats: 300, type: 'lnaddress' }], budgetLeftSats: 1000 });
    open('boost');
    expect(byKey('boost-qr')).not.toBeNull();
    byKey('boost-wallet')!.click();
    await settle();
    expect(text()).toContain('Bob bob@pay.example.com');
    expect(asked).not.toContain('POST /api/boost/confirm'); // nothing paid until Send
  });

  it('after Send, what may have gone is said plainly, never “nothing was sent”', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', address: 'alice@pay.example.com', sats: 700, type: 'lnaddress' }, { name: 'Bob', address: 'bob@pay.example.com', sats: 300, type: 'lnaddress' }], budgetLeftSats: 1000 });
    replies['POST /api/boost/confirm'] = () => ({ paidSats: 0, unknownSats: 700, budgetLeftSats: 0, outcomes: [
      { name: 'Alice', address: 'alice@pay.example.com', sats: 700, status: 'unknown', note: 'Not sure this went through: check your wallet before trying again' },
      { name: 'Bob', address: 'bob@pay.example.com', sats: 300, status: 'unpaid', note: 'Not paid: not enough in the wallet' },
    ] });
    open('boost');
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
    open('boost');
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
    open('add-wallet');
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
    open('add-wallet');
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
    open('add-wallet');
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
      open('add-wallet');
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
    open('add-wallet');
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
    open('boost');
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
    open('boost');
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
    open('boost');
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
    open('boost');
    await settle();
    expect(text()).toContain('A boost of 500 sats to this episode is being sent now.');
  });

  it('a keysend show saved by an older version is read again from the feed before the review', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    const NODE = `02${'a'.repeat(64)}`;
    replies['GET /api/fetch'] = () => ({ raw: `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>
      <item><title>One</title><guid>e</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/>
      <podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Host" type="node" address="${NODE}" customKey="696969" customValue="acct" split="100"/></podcast:value></item></channel></rss>` });
    const sent: unknown[] = [];
    replies['POST /api/boost/prepare'] = (init) => { sent.push(JSON.parse(String(init?.body)).value); return { confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Host', address: NODE, sats: 1000, type: 'node', account: 'acct' }], budgetLeftSats: 1000 }; };
    // Saved before routing records were kept: the account was lost, and there is no format.
    const old: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: NODE, split: 100, fee: false }] };
    const ep = { ...episode(old), id: 'https://example.com/feed\u0001e' };
    const dialog = { kind: 'boost', episode: ep, show: undefined };
    app.router.openDialog(dialog as never);
    component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
    flushSync();
    byKey('boost-wallet')!.click();
    await settle(50);
    expect(asked).toContain('GET /api/fetch');
    expect(sent).toEqual([expect.objectContaining({ format: VALUE_FORMAT, recipients: [expect.objectContaining({ customKey: '696969', customValue: 'acct' })] })]);
    expect(text()).toContain('account acct');
  });

  it('a guest episode whose own block can’t be used stops the wallet boost: never the show’s recipients instead', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['POST /api/boost/recent'] = () => ({ attempts: [] });
    // The reviewer's case: the guest's node has a routing key but no account value.
    const { show, episodes } = parseFeed(`<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>
    <podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Host" type="lnaddress" address="host@pay.example.com" split="100"/></podcast:value>
    <item><title>Guest</title><guid>g</guid><enclosure url="https://example.com/g.mp3" type="audio/mpeg"/>
    <podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="02${'a'.repeat(64)}" customKey="696969" split="100"/></podcast:value></item></channel></rss>`, 'https://example.com/feed');
    const dialog = { kind: 'boost', episode: episodes[0]!, show };
    app.router.openDialog(dialog as never);
    component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
    flushSync();
    await settle();
    expect(text()).toContain('This episode’s payment details can’t be used');
    expect(byKey('boost-wallet')).toBeNull();
    expect(byKey('boost-qr')).toBeNull();
    expect(text()).not.toContain('host@pay.example.com');
    expect(asked).not.toContain('POST /api/boost/prepare');
  });

  const FEED = (items: string, show = '') => ({ raw: `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>${show}${items}</channel></rss>` });
  const ITEM = (guid: string, value = '') => `<item><title>One</title><guid>${guid}</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/>${value}</item>`;
  const NODE = `02${'a'.repeat(64)}`;
  const oldKeysend: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: NODE, split: 100, fee: false }] };
  function openOld(value: ValueBlock, ownBlock = true) {
    const ep = { ...episode(value), id: 'https://example.com/feed\u0001e', value: ownBlock ? value : undefined };
    const dialog = { kind: 'boost', episode: ep, show: ownBlock ? undefined : { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', value } };
    app.router.openDialog(dialog as never);
    component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
    flushSync();
  }

  it('the refreshed feed hasn’t got this episode: the wallet review stops, nothing is prepared', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['GET /api/fetch'] = () => FEED(ITEM('another-episode', `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Host" type="node" address="${NODE}" split="100"/></podcast:value>`));
    openOld(oldKeysend);
    byKey('boost-wallet')!.click();
    await settle(50);
    expect(text()).toContain('This episode’s payment details can’t be checked now');
    expect(asked).not.toContain('POST /api/boost/prepare');
  });

  it('an episode’s own block is never swapped for the show’s (the episode is there, but without its block)', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    replies['GET /api/fetch'] = () => FEED(ITEM('e'), `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Show host" type="node" address="02${'b'.repeat(64)}" split="100"/></podcast:value>`);
    openOld(oldKeysend);
    byKey('boost-wallet')!.click();
    await settle(50);
    expect(text()).toContain('This episode’s payment details can’t be checked now');
    expect(asked).not.toContain('POST /api/boost/prepare');
  });

  it('after a refresh the QR choice names the recipient the QR request now uses, and a code for anyone else is not shown', async () => {
    app.wallet = ON;
    replies['GET /api/wallet'] = () => ON;
    // Saved: Alice by Lightning address, and a keysend node from an older version.
    const old: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [
      { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 60, fee: false },
      { name: 'Host', type: 'node', address: NODE, split: 40, fee: false },
    ] };
    // The feed now: Bob instead of Alice.
    replies['GET /api/fetch'] = () => FEED(ITEM('e', `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Bob" type="lnaddress" address="bob@pay.example.com" split="60"/><podcast:valueRecipient name="Host" type="node" address="${NODE}" split="40"/></podcast:value>`));
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [], budgetLeftSats: 1000 });
    replies['POST /api/boost/cancel'] = () => ({ ok: true });
    openOld(old);
    expect(text()).toContain('Boost to Alice');
    byKey('boost-wallet')!.click();
    await settle(50);
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Back')!.click();
    flushSync();
    expect(text()).toContain('Boost to Bob (bob@pay.example.com)');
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
    open('boost');
    await settle();
    expect(text()).toContain('Host');
    expect(text()).toContain('account acct');
    expect(text()).toContain('A Show: One');
    expect(text()).toMatch(/started \d\d:\d\d \(1 h ago\)/); // when, to find it in the wallet's history
    expect(text()).toContain(`Payment hash ${'cd'.repeat(32)}`); // and the hash the wallet lists it under
  });
});
