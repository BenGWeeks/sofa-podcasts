// The boost and add-wallet dialogs, mounted with payments unlocked (as the test build has them).
// The server is faked: no wallet, relay or Lightning address is contacted.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Show } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';

vi.mock('../shared/features.ts', () => ({ PAYMENTS: true, AUTO_STATUS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

let replies: Record<string, (init?: RequestInit) => unknown> = {};
const asked: string[] = [];
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  asked.push(key);
  const reply = replies[key];
  return reply ? new Response(JSON.stringify(reply(init))) : new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const WalletDialog = (await import('../src/ui/dialogs/WalletDialog.svelte')).default;

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [
  { name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 70, fee: false },
  { name: 'Bob', type: 'lnaddress', address: 'bob@pay.example.com', split: 30, fee: false },
] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock) => ({ id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value }) as Episode;
const NOT_ADDED = { configured: false, walletLabel: null, keptIn: null, enabled: false, dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500, satsPerMinute: 10, streamingShows: [] };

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
  replies = { 'GET /api/wallet': () => NOT_ADDED };
});
afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  app.router.dialogs.length = 0;
  vi.restoreAllMocks();
});

describe('boost by QR code', () => {
  const invoice = (ms: number, verifiable = false) => () => ({ id: 'q1', invoice: 'lnbc1u1pfake', recipient: 'Alice', sats: 1000, expiresAt: Date.now() + ms, verifiable });

  it('is the default: it names who it goes to, shows the code, and hides it when it expires', async () => {
    replies['POST /api/qr/invoice'] = invoice(1200);
    open('boost');
    expect(text()).toContain('Boost to Alice');
    expect(byKey('boost-wallet')).toBeNull(); // no wallet: QR only
    byKey('boost-qr')!.click();
    await settle();
    expect(qr()).not.toBeNull();
    expect(text()).toContain('Paid on your phone? Thanks!');
    await settle(2200);
    expect(qr()).toBeNull();
    expect(text()).toMatch(/That code expired/);
    expect(asked).not.toContain('GET /api/qr/paid'); // the recipient can't say: not asked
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

  it('says when it is paid, if the recipient can tell', async () => {
    replies['POST /api/qr/invoice'] = invoice(600_000, true);
    replies['GET /api/qr/paid'] = () => ({ paid: true });
    open('boost');
    byKey('boost-qr')!.click();
    await settle(3200);
    expect(qr()).toBeNull();
    expect(text()).toContain('Paid. Thank you');
  });

  it('a show with only keysend recipients needs a connected wallet, and points to Add wallet', async () => {
    open('boost', keysendOnly);
    expect(text()).toContain('This show needs a connected wallet');
    expect(byKey('boost-qr')).toBeNull();
    expect(byKey('boost-add-wallet')!.textContent).toBe('Add wallet');
  });

  it('with a wallet switched on, both: the code, or one press from the wallet (after a review)', async () => {
    app.wallet = { ...NOT_ADDED, configured: true, enabled: true, walletLabel: 'abcd…' };
    replies['POST /api/boost/prepare'] = () => ({ confirmId: 'c1', totalSats: 1000, splits: [{ name: 'Alice', sats: 700, type: 'lnaddress' }, { name: 'Bob', sats: 300, type: 'lnaddress' }], budgetLeftSats: 1000, expiresAt: Date.now() + 60_000 });
    open('boost');
    expect(byKey('boost-qr')).not.toBeNull();
    byKey('boost-wallet')!.click();
    await settle();
    expect(text()).toContain('Bob');
    expect(asked).not.toContain('POST /api/boost/confirm'); // nothing paid until Send
  });
});

describe('add wallet', () => {
  const opened = () => ({ ok: true, url: 'http://192.168.1.20:8766/pair/0123456789abcdef0123456789abcdef', expiresAt: Date.now() + 300_000 });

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
    replies['GET /api/wallet'] = () => ({ ...NOT_ADDED, configured: true, walletLabel: 'abcd…', keptIn: 'keyring' });
    await settle(1200);
    expect(close).toHaveBeenCalled();
    expect(app.wallet.configured).toBe(true);
    expect(app.toasts.map((t) => t.text)).toContain('Wallet added (abcd…)');
    expect(asked).toContain('DELETE /api/wallet/pairing');
  });

  it('says when the code has expired, and offers a new one', async () => {
    replies['POST /api/wallet/pairing'] = () => ({ ...opened(), expiresAt: Date.now() + 500 });
    open('add-wallet');
    await settle(1300);
    expect(qr()).toBeNull();
    expect(text()).toContain('That code has expired');
    expect(byKey('aw-again')).not.toBeNull();
  });
});
