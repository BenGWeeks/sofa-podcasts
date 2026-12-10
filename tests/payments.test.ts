/**
 * Payment safety. Every test here uses MockWallet, which cannot reach any network:
 * no test can ever send a real payment.
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';
import { invoiceAmountMsats } from '../server/payments/bolt11.ts';
import { BOOSTAGRAM_TLV, hexUtf8 } from '../server/payments/boostagram.ts';
import { invoiceForAddress } from '../server/payments/lnurl.ts';
import { MockWallet } from '../server/payments/mock-wallet.ts';
import { ALLOWED_METHODS, requestEvent } from '../server/payments/nwc-wallet.ts';
import { hexBytes, parseNwcUri, walletLabel } from '../server/payments/nwc-uri.ts';
import { getPublicKey } from 'nostr-tools/pure';
import { CONFIRM_TTL_MS, PaymentRefused, PaymentService } from '../server/payments/service.ts';
import { memoryStateStore, type PaymentState } from '../server/payments/state.ts';
import type { BoostRequest } from '../shared/payments.ts';
import type { ValueBlock } from '../src/lib/value.ts';

const HOST = `02${'a'.repeat(64)}`;
const PRODUCER = `03${'b'.repeat(64)}`;
const value: ValueBlock = {
  type: 'lightning', method: 'keysend',
  recipients: [
    { name: 'Host', type: 'node', address: HOST, split: 90, fee: false, customKey: '696969', customValue: 'hostwallet' },
    { name: 'Producer', type: 'node', address: PRODUCER, split: 10, fee: false },
  ],
};
const meta = { podcast: 'A Show', episode: 'Episode 1', feedUrl: 'https://example.com/feed.xml', episodeGuid: 'ep-1', timestampSeconds: 125 };
const boost = (sats: number, extra: Partial<BoostRequest> = {}): BoostRequest => ({ sats, value, meta, message: 'Great show', ...extra });

function setup(state: Partial<PaymentState> = { paymentsEnabled: true, maxPaymentSats: 100_000 }, opts: { budget?: number; wallet?: MockWallet | null } = {}) {
  let now = new Date(2026, 11, 9, 20, 0, 0).getTime();
  const wallet = opts.wallet === undefined ? new MockWallet() : opts.wallet;
  const store = memoryStateStore({ maxPaymentSats: 100_000, ...state });
  const getJson = vi.fn();
  let n = 0;
  const service = new PaymentService({
    state: store,
    wallet: () => ({ label: wallet ? 'mock' : null, keptIn: wallet ? 'file' : null, open: async () => wallet! }),
    defaultDailyBudget: opts.budget ?? 1000,
    getJson,
    appVersion: 'test',
    now: () => now,
    newId: () => `id-${++n}`,
    unlocked: true, // these are the rules for when payments are unlocked; the lock is in payments-lock.test.ts
  });
  return { service, wallet: wallet!, store, getJson, advance: (ms: number) => { now += ms; } };
}

const SHOW = 'https://example.com/feed';

describe('payments are off by default', () => {
  it('a fresh state has payments switched off', () => {
    expect(memoryStateStore().get().paymentsEnabled).toBe(false);
  });

  it('refuses to prepare or stream while off, and pays nothing', async () => {
    const { service, wallet } = setup({});
    expect(() => service.prepareBoost(boost(100))).toThrow(PaymentRefused);
    await expect(service.stream({ showKey: 'x', minutes: 5, value, meta })).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(0);
  });

  it('refuses without a wallet', () => {
    const { service } = setup({ paymentsEnabled: true }, { wallet: null });
    expect(() => service.prepareBoost(boost(100))).toThrow(/No wallet/);
  });

  it('switching off forgets boosts waiting for confirmation', async () => {
    const { service, wallet } = setup();
    const prepared = service.prepareBoost(boost(100));
    service.updateSettings({ enabled: false });
    service.updateSettings({ enabled: true });
    await expect(service.confirm(prepared.confirmId)).rejects.toThrow(/already sent or cancelled/);
    expect(wallet.calls).toHaveLength(0);
  });
});

describe('boosts need an explicit confirm', () => {
  it('prepare pays nothing; confirm pays each split once, with a boostagram', async () => {
    const { service, wallet } = setup();
    const prepared = service.prepareBoost(boost(500));
    expect(prepared.splits).toEqual([{ name: 'Host', sats: 450, type: 'node' }, { name: 'Producer', sats: 50, type: 'node' }]);
    expect(wallet.calls).toHaveLength(0);
    const result = await service.confirm(prepared.confirmId);
    expect(result.paidSats).toBe(500);
    expect(wallet.calls.map((c) => [c.pubkey, c.amountMsats])).toEqual([[HOST, 450_000], [PRODUCER, 50_000]]);
    const tlv = wallet.calls[0]!.tlvRecords!;
    const record = JSON.parse(Buffer.from(tlv.find((t) => t.type === BOOSTAGRAM_TLV)!.value, 'hex').toString('utf8'));
    expect(record).toMatchObject({ action: 'boost', message: 'Great show', value_msat: 450_000, value_msat_total: 500_000, podcast: 'A Show', episode: 'Episode 1', ts: 125, app_name: 'Sofa Podcasts' });
    expect(tlv.find((t) => t.type === 696969)!.value).toBe(hexUtf8('hostwallet'));
  });

  it('a confirmation works once only', async () => {
    const { service, wallet } = setup();
    const { confirmId } = service.prepareBoost(boost(100));
    await service.confirm(confirmId);
    await expect(service.confirm(confirmId)).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(2);
  });

  it('an unknown or forged confirmation pays nothing', async () => {
    const { service, wallet } = setup();
    service.prepareBoost(boost(100));
    await expect(service.confirm('id-999')).rejects.toThrow(PaymentRefused);
    await expect(service.confirm(undefined)).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(0);
  });

  it('a confirmation expires', async () => {
    const { service, wallet, advance } = setup();
    const { confirmId } = service.prepareBoost(boost(100));
    advance(CONFIRM_TTL_MS + 1);
    await expect(service.confirm(confirmId)).rejects.toThrow(/too long/);
    expect(wallet.calls).toHaveLength(0);
  });

  it('cancel forgets it', async () => {
    const { service } = setup();
    const { confirmId } = service.prepareBoost(boost(100));
    service.cancel(confirmId);
    await expect(service.confirm(confirmId)).rejects.toThrow(PaymentRefused);
  });

  it('refuses fractional, zero and huge amounts', () => {
    const { service } = setup();
    for (const sats of [0, -1, 1.5, 2_000_000, NaN]) expect(() => service.prepareBoost(boost(sats))).toThrow(PaymentRefused);
  });

  it('refuses a value block with no valid recipients', () => {
    const { service } = setup();
    expect(() => service.prepareBoost(boost(100, { value: { type: 'lightning', method: 'keysend', recipients: [{ name: 'x', type: 'node', address: 'nope', split: 1, fee: false }] } }))).toThrow(/no usable value block/);
  });
});

describe('daily budget', () => {
  it('refuses a boost bigger than what is left today', () => {
    const { service } = setup({ paymentsEnabled: true }, { budget: 300 });
    expect(() => service.prepareBoost(boost(500))).toThrow(/budget/);
  });

  it('is enforced again at confirm time (two boosts prepared together)', async () => {
    const { service, wallet } = setup({ paymentsEnabled: true }, { budget: 1000 });
    const a = service.prepareBoost(boost(700));
    const b = service.prepareBoost(boost(700));
    await service.confirm(a.confirmId);
    await expect(service.confirm(b.confirmId)).rejects.toThrow(/budget/);
    expect(wallet.calls.reduce((s, c) => s + c.amountMsats, 0)).toBe(700_000);
  });

  it('counts what was paid in the last 24 hours', async () => {
    const { service, advance } = setup({ paymentsEnabled: true }, { budget: 1000 });
    await service.confirm(service.prepareBoost(boost(400)).confirmId);
    expect(service.status().spentSats).toBe(400);
    advance(24 * 3600_000 - 1);
    expect(service.status().spentSats).toBe(400);
    advance(1);
    expect(service.status().spentSats).toBe(0);
  });

  it('refunds a payment the wallet refused, but not one that may have gone through', async () => {
    const wallet = new MockWallet();
    wallet.failFor.add(PRODUCER);
    wallet.timeoutFor.add(HOST);
    const { service } = setup({ paymentsEnabled: true }, { budget: 1000, wallet });
    const result = await service.confirm(service.prepareBoost(boost(500)).confirmId);
    expect(result.paidSats).toBe(0);
    expect(result.outcomes.every((o) => !o.ok)).toBe(true);
    // Host's 450 timed out (unknown): still counted. Producer's 50 was refused: refunded.
    expect(service.status().spentSats).toBe(450);
  });

  it('settings cannot set a negative or absurd budget', () => {
    const { service } = setup();
    service.updateSettings({ dailyBudgetSats: -5 });
    service.updateSettings({ dailyBudgetSats: 5_000_000 });
    expect(service.status().dailyBudgetSats).toBe(1000);
    service.updateSettings({ dailyBudgetSats: 250 });
    expect(service.status().dailyBudgetSats).toBe(250);
  });

  it('refuses anything bigger than the largest payment allowed, boost or stream', async () => {
    const { service, wallet } = setup({ paymentsEnabled: true, maxPaymentSats: 200, streamingShows: [SHOW] }, { budget: 10_000 });
    expect(() => service.prepareBoost(boost(500))).toThrow(/largest payment/);
    service.updateSettings({ satsPerMinute: 100 });
    expect((await service.stream({ showKey: SHOW, minutes: 5, value, meta })).skipped).toMatch(/largest payment/);
    expect(wallet.calls).toHaveLength(0);
    // Lowered between prepare and confirm: still refused, nothing paid, nothing counted.
    service.updateSettings({ maxPaymentSats: 1000 });
    const prepared = service.prepareBoost(boost(500));
    service.updateSettings({ maxPaymentSats: 100 });
    await expect(service.confirm(prepared.confirmId)).rejects.toThrow(/largest payment/);
    expect(wallet.calls).toHaveLength(0);
    expect(service.status().spentSats).toBe(0);
  });
});

describe('streaming sats', () => {
  it('needs the per-show opt-in', async () => {
    const { service, wallet } = setup();
    await expect(service.stream({ showKey: SHOW, minutes: 5, value, meta })).rejects.toThrow(/not switched on/);
    service.setStreaming(SHOW, true);
    const result = await service.stream({ showKey: SHOW, minutes: 5, value, meta });
    expect(result.paidSats).toBe(50);
    expect(wallet.calls).toHaveLength(2);
    const record = JSON.parse(Buffer.from(wallet.calls[0]!.tlvRecords![0]!.value, 'hex').toString('utf8'));
    expect(record.action).toBe('stream');
  });

  it('never pays for more minutes than have passed', async () => {
    const { service, wallet, advance } = setup({ paymentsEnabled: true, streamingShows: [SHOW] });
    await service.stream({ showKey: SHOW, minutes: 5, value, meta });
    advance(60_000);
    const second = await service.stream({ showKey: SHOW, minutes: 10, value, meta });
    // 1 minute (+15 s slack) at 10 sats/min = 12 sats, split 90/10 and rounded down: 10 + 1.
    expect(second.paidSats).toBe(11);
    expect(wallet.calls.length).toBe(4);
  });

  it('caps one payment at ten minutes', async () => {
    const { service } = setup({ paymentsEnabled: true, streamingShows: [SHOW] });
    const result = await service.stream({ showKey: SHOW, minutes: 600, value, meta });
    expect(result.paidSats).toBe(100);
  });

  it('skips when the budget is used up', async () => {
    const { service, wallet } = setup({ paymentsEnabled: true, streamingShows: [SHOW] }, { budget: 20 });
    const result = await service.stream({ showKey: SHOW, minutes: 5, value, meta });
    expect(result.skipped).toMatch(/budget/);
    expect(wallet.calls).toHaveLength(0);
  });

  it('opting out stops it', async () => {
    const { service } = setup({ paymentsEnabled: true, streamingShows: [SHOW] });
    service.setStreaming(SHOW, false);
    await expect(service.stream({ showKey: SHOW, minutes: 1, value, meta })).rejects.toThrow(PaymentRefused);
  });
});

describe('Lightning addresses', () => {
  const invoice = 'lnbc1u1pjexample'; // 1 micro-BTC = 100 sats
  it('fetches an invoice and checks its amount', async () => {
    const getJson = vi.fn()
      .mockResolvedValueOnce({ tag: 'payRequest', callback: 'https://example.com/cb', minSendable: 1000, maxSendable: 1e9, commentAllowed: 10 })
      .mockResolvedValueOnce({ pr: invoice });
    await expect(invoiceForAddress('host@example.com', 100_000, 'a long comment here', getJson)).resolves.toBe(invoice);
    expect(getJson.mock.calls[0]![0]).toBe('https://example.com/.well-known/lnurlp/host');
    expect(getJson.mock.calls[1]![0]).toBe('https://example.com/cb?amount=100000&comment=a+long+com');
  });

  it('refuses an invoice for a different amount', async () => {
    const getJson = vi.fn()
      .mockResolvedValueOnce({ tag: 'payRequest', callback: 'https://example.com/cb', minSendable: 1000, maxSendable: 1e9 })
      .mockResolvedValueOnce({ pr: 'lnbc2u1pjexample' });
    await expect(invoiceForAddress('host@example.com', 100_000, undefined, getJson)).rejects.toThrow(/does not match/);
  });

  it('pays lnaddress recipients by invoice through the service', async () => {
    const { service, wallet, getJson } = setup();
    getJson.mockResolvedValueOnce({ tag: 'payRequest', callback: 'https://example.com/cb', minSendable: 1000, maxSendable: 1e9 }).mockResolvedValueOnce({ pr: invoice });
    const v: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 1, fee: false }] };
    const result = await service.confirm(service.prepareBoost(boost(100, { value: v })).confirmId);
    expect(result.paidSats).toBe(100);
    expect(wallet.calls).toEqual([{ method: 'pay_invoice', amountMsats: 100_000, invoice }]);
  });

  it('reads BOLT 11 amounts', () => {
    expect(invoiceAmountMsats('lnbc2500u1pvjluez')).toBe(250_000_000);
    expect(invoiceAmountMsats('lnbc20m1pvjluez')).toBe(2_000_000_000);
    expect(invoiceAmountMsats('lnbc10n1pvjluez')).toBe(1000);
    expect(invoiceAmountMsats('lnbc1pvjluez')).toBeNull();
    expect(invoiceAmountMsats('nonsense')).toBeNull();
  });
});

describe('Nostr Wallet Connect', () => {
  const secret = '1'.repeat(64);
  const walletPubkey = getPublicKey(hexBytes('2'.repeat(64)));
  const uri = `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example.com&secret=${secret}`;

  it('parses a connection string and labels it without the secret', () => {
    const conn = parseNwcUri(uri);
    expect(conn.relays).toEqual(['wss://relay.example.com/']);
    expect(walletLabel(conn)).not.toContain(secret);
  });

  it('errors never echo the string', () => {
    try { parseNwcUri(uri.replace('wss://', 'ws://')); } catch (e) { expect((e as Error).message).not.toContain(secret); }
    expect(() => parseNwcUri('nostr+walletconnect://bad')).toThrow();
  });

  it('only four methods can ever be sent', () => {
    expect([...ALLOWED_METHODS]).toEqual(['pay_keysend', 'pay_invoice', 'get_info', 'get_balance']);
    const conn = parseNwcUri(uri);
    expect(() => requestEvent(conn, 'make_invoice', {}, 'nip44_v2', 1)).toThrow(/Refusing/);
    expect(() => requestEvent(conn, 'multi_pay_invoice', {}, 'nip44_v2', 1)).toThrow(/Refusing/);
    expect(requestEvent(conn, 'get_info', {}, 'nip44_v2', 1).kind).toBe(23194);
  });
});
