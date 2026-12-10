/**
 * Payment safety. Every test here uses MockWallet, which cannot reach any network, and made-up
 * Lightning addresses (tests/lnurl-fixtures.ts): no test can ever send a real payment.
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';
import { decodeInvoice, invoiceAmountMsats } from '../server/payments/bolt11.ts';
import { BOOSTAGRAM_TLV, hexUtf8 } from '../server/payments/boostagram.ts';
import { requestInvoice } from '../server/payments/lnurl.ts';
import { MockWallet } from '../server/payments/mock-wallet.ts';
import { ALLOWED_METHODS, requestEvent } from '../server/payments/nwc-wallet.ts';
import { hexBytes, parseNwcUri, walletLabel } from '../server/payments/nwc-uri.ts';
import { getPublicKey } from 'nostr-tools/pure';
import { CONFIRM_TTL_MS, NOTES, PaymentRefused, PaymentService } from '../server/payments/service.ts';
import { memoryStateStore, sanitise, type PaymentState } from '../server/payments/state.ts';
import { PaymentError } from '../server/payments/wallet.ts';
import type { BoostRequest } from '../shared/payments.ts';
import { cleanValueBlock, unusableValue, VALUE_FORMAT, type ValueBlock } from '../src/lib/value.ts';
import { TEST_NODE, sha256, signedInvoice } from './invoice-fixtures.ts';
import { METADATA, fakeAddress, metadataFor } from './lnurl-fixtures.ts';

const HOST = `02${'a'.repeat(64)}`;
const PRODUCER = `03${'b'.repeat(64)}`;
const value: ValueBlock = {
  type: 'lightning', method: 'keysend', format: VALUE_FORMAT,
  recipients: [
    { name: 'Host', type: 'node', address: HOST, split: 90, fee: false, customKey: '696969', customValue: 'hostwallet' },
    { name: 'Producer', type: 'node', address: PRODUCER, split: 10, fee: false },
  ],
};
const byAddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 1, fee: false }] };
const meta = { podcast: 'A Show', episode: 'Episode 1', feedUrl: 'https://example.com/feed.xml', episodeGuid: 'ep-1', timestampSeconds: 125 };
const boost = (sats: number, extra: Partial<BoostRequest> = {}): BoostRequest => ({ sats, value, meta, message: 'Great show', ...extra });
const WALL = Date.UTC(2026, 11, 9, 20);

function setup(state: Partial<PaymentState> = { paymentsEnabled: true, maxPaymentSats: 100_000 }, opts: { budget?: number; wallet?: MockWallet | null; expiry?: number } = {}) {
  let now = 1_000_000, wall = WALL;
  const wallet = opts.wallet === undefined ? new MockWallet() : opts.wallet;
  const store = memoryStateStore({ maxPaymentSats: 100_000, ...state });
  const address = fakeAddress({ now: () => wall, expiry: opts.expiry });
  const getJson = vi.fn(address.getJson);
  let n = 0;
  const w = { label: wallet ? 'mock' : null as string | null, generation: 1 };
  const service = new PaymentService({
    state: store,
    wallet: () => ({ label: w.label, keptIn: w.label ? 'file' : null, generation: w.generation, open: async () => wallet! }),
    defaultDailyBudget: opts.budget ?? 1000,
    getJson,
    appVersion: 'test',
    now: () => now,
    wallNow: () => wall,
    newId: () => `id-${++n}`,
    unlocked: true, // these are the rules for when payments are unlocked; the lock is in payments-lock.test.ts
  });
  const advance = (ms: number) => { now += ms; wall += ms; };
  /** Another wallet was added (or this one removed and added again). */
  const changeWallet = () => { w.generation++; };
  return { service, wallet: wallet!, store, getJson, address, advance, changeWallet };
}

describe('payments are off by default', () => {
  it('a fresh state has payments switched off', () => {
    expect(memoryStateStore().get().paymentsEnabled).toBe(false);
  });

  it('refuses to prepare while off, and pays nothing', async () => {
    const { service, wallet } = setup({});
    await expect(service.prepareBoost(boost(100))).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(0);
  });

  it('refuses without a wallet', async () => {
    const { service } = setup({ paymentsEnabled: true }, { wallet: null });
    await expect(service.prepareBoost(boost(100))).rejects.toThrow(/No wallet/);
  });

  it('switching off forgets boosts waiting for confirmation', async () => {
    const { service, wallet } = setup();
    const prepared = await service.prepareBoost(boost(100));
    service.updateSettings({ enabled: false });
    service.updateSettings({ enabled: true });
    await expect(service.confirm(prepared.confirmId)).rejects.toThrow(/already sent or cancelled/);
    expect(wallet.calls).toHaveLength(0);
  });
});

describe('boosts need an explicit confirm', () => {
  it('prepare pays nothing; confirm pays each split once, with a boostagram', async () => {
    const { service, wallet } = setup();
    const prepared = await service.prepareBoost(boost(500));
    expect(prepared.splits).toEqual([{ name: 'Host', address: HOST, sats: 450, type: 'node', account: 'hostwallet' }, { name: 'Producer', address: PRODUCER, sats: 50, type: 'node' }]);
    expect(wallet.calls).toHaveLength(0);
    const result = await service.confirm(prepared.confirmId);
    expect(result).toMatchObject({ paidSats: 500, unknownSats: 0 });
    expect(result.outcomes.map((o) => o.status)).toEqual(['paid', 'paid']);
    expect(wallet.calls.map((c) => [c.pubkey, c.amountMsats])).toEqual([[HOST, 450_000], [PRODUCER, 50_000]]);
    const tlv = wallet.calls[0]!.tlvRecords!;
    const record = JSON.parse(Buffer.from(tlv.find((t) => t.type === BOOSTAGRAM_TLV)!.value, 'hex').toString('utf8'));
    expect(record).toEqual({ action: 'boost', message: 'Great show', value_msat: 450_000, value_msat_total: 500_000, app_name: 'Sofa Podcasts' });
    expect(tlv.find((t) => t.type === 696969)!.value).toBe(hexUtf8('hostwallet'));
  });

  it('the boostagram has only the app, the amounts and the owner’s message: nothing from the feed, not even titles (a token can hide in any)', async () => {
    const { service, wallet } = setup();
    const TOKEN = 'sub7f3k9q2token';
    // A plain-looking guid that is really the subscriber's token, a UUID-shaped podcast guid, a
    // private feed address, and the token in the episode's and the show's titles.
    const priv = { ...meta, podcast: `Members feed ${TOKEN}`, episode: `Bonus for ${TOKEN}`, feedUrl: `https://premium.example.com/feed.xml?token=${TOKEN}`, podcastGuid: '917393e3-1b1e-5cef-ace4-edaa54e1f810', episodeGuid: `ep-1-${TOKEN}` };
    await service.confirm((await service.prepareBoost(boost(500, { meta: priv, senderName: 'Ben' }))).confirmId);
    const all = wallet.calls.flatMap((c) => c.tlvRecords!.map((t) => Buffer.from(t.value, 'hex').toString('utf8'))).join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('917393e3');
    expect(all).not.toContain('premium.example.com');
    const record = JSON.parse(Buffer.from(wallet.calls[0]!.tlvRecords!.find((t) => t.type === BOOSTAGRAM_TLV)!.value, 'hex').toString('utf8'));
    expect(Object.keys(record).sort()).toEqual(['action', 'app_name', 'message', 'value_msat', 'value_msat_total']);
    expect(all).not.toMatch(/Members feed|Bonus for/);
  });

  it('a keysend payment’s reference is its payment hash, from a preimage chosen here and sent with it; other proof is not proof', async () => {
    const { service, wallet } = setup();
    await service.confirm((await service.prepareBoost(boost(500))).confirmId);
    const [call] = wallet.calls;
    expect(call!.preimage).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(wallet.calls.map((c) => c.preimage)).size).toBe(2); // one per split
  });

  it('an episode block that can’t be used stops the payment: never the show’s recipients instead', async () => {
    const { service, wallet } = setup();
    await expect(service.prepareBoost(boost(500, { value: unusableValue('keysend') }))).rejects.toThrow(/payment details can’t be used/);
    expect(wallet.calls).toHaveLength(0);
  });

  it('a review is withdrawn only by a boost of that episode started since, not by an old one being dropped', async () => {
    const { service, advance } = setup({ paymentsEnabled: true, maxPaymentSats: 100_000 }, { budget: 10_000 });
    await service.confirm((await service.prepareBoost(boost(100))).confirmId); // episode 1, long ago
    advance(25 * 3600_000);
    const a = await service.prepareBoost(boost(100)); // reviewed with the old boost on record
    // Another episode's boost drops episode 1's old row from the record.
    await service.confirm((await service.prepareBoost(boost(100, { meta: { ...meta, episodeGuid: 'ep-2' } }))).confirmId);
    await expect(service.confirm(a.confirmId)).resolves.toMatchObject({ paidSats: 100 });
  });

  it('a keysend recipient saved by an older version (no format) is not paid until the feed is read again', async () => {
    const { service, wallet } = setup();
    const { format: _, ...old } = value;
    await expect(service.prepareBoost(boost(500, { value: old }))).rejects.toThrow(/need refreshing/);
    expect(wallet.calls).toHaveLength(0);
    // A Lightning address can't lose a routing record: that is fine as it was.
    expect(cleanValueBlock({ ...old, format: 1 })?.format).toBeUndefined();
  });

  it('a confirmation works once only', async () => {
    const { service, wallet } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    await service.confirm(confirmId);
    await expect(service.confirm(confirmId)).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(2);
  });

  it('an unknown or forged confirmation pays nothing', async () => {
    const { service, wallet } = setup();
    await service.prepareBoost(boost(100));
    await expect(service.confirm('id-999')).rejects.toThrow(PaymentRefused);
    await expect(service.confirm(undefined)).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(0);
  });

  it('a confirmation expires', async () => {
    const { service, wallet, advance } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    advance(CONFIRM_TTL_MS + 1);
    await expect(service.confirm(confirmId)).rejects.toThrow(/too long/);
    expect(wallet.calls).toHaveLength(0);
  });

  it('cancel forgets it', async () => {
    const { service } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    service.cancel(confirmId);
    await expect(service.confirm(confirmId)).rejects.toThrow(PaymentRefused);
  });

  it('refuses fractional, zero and huge amounts', async () => {
    const { service } = setup();
    for (const sats of [0, -1, 1.5, 2_000_000, NaN]) await expect(service.prepareBoost(boost(sats))).rejects.toThrow(PaymentRefused);
  });

  it('refuses a value block with no valid recipients', async () => {
    const { service } = setup();
    await expect(service.prepareBoost(boost(100, { value: { type: 'lightning', method: 'keysend', recipients: [{ name: 'x', type: 'node', address: 'nope', split: 1, fee: false }] } }))).rejects.toThrow(/no usable value block/);
  });
});

describe('the wallet or the switch changing stops payments', () => {
  it('a boost reviewed before another wallet was added is not paid from the new one', async () => {
    const { service, wallet, changeWallet } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    changeWallet();
    await expect(service.confirm(confirmId)).rejects.toThrow(/review the boost again/);
    expect(wallet.calls).toHaveLength(0);
  });

  it('removing the wallet while a boost is being paid stops the splits not yet sent, and gives them back', async () => {
    const wallet = new MockWallet();
    const { service, changeWallet } = setup(undefined, { wallet });
    const { confirmId } = await service.prepareBoost(boost(500));
    wallet.slow = async () => { changeWallet(); }; // Remove pressed while the first split is with the wallet
    const result = await service.confirm(confirmId);
    expect(wallet.calls.map((c) => c.pubkey)).toEqual([HOST]);
    expect(result.outcomes.map((o) => [o.status, o.note])).toEqual([['paid', undefined], ['unpaid', NOTES.stopped]]);
    expect(service.status().spentSats).toBe(450);
  });

  it('lowering either limit while a boost is being paid stops the unsent rest, and gives back only that', async () => {
    for (const lower of [{ maxPaymentSats: 50 }, { dailyBudgetSats: 100 }]) {
      const wallet = new MockWallet();
      const { service } = setup(undefined, { wallet, budget: 1000 });
      const { confirmId } = await service.prepareBoost(boost(500));
      const pending = await service.prepareBoost(boost(100, { meta: { ...meta, episodeGuid: 'ep-2' } }));
      wallet.slow = async () => { service.updateSettings(lower); };
      const result = await service.confirm(confirmId);
      expect(wallet.calls).toHaveLength(1); // the host's split had gone
      expect(result.outcomes.map((o) => o.status)).toEqual(['paid', 'unpaid']);
      expect(result.outcomes[1]).toMatchObject({ note: NOTES.stopped });
      expect(service.status().spentSats).toBe(450); // what was sent stays counted; the producer's 50 went back
      await expect(service.confirm(pending.confirmId)).rejects.toThrow(PaymentRefused); // and waiting grants are withdrawn
    }
  });

  it('raising a limit withdraws nothing', async () => {
    const { service } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    service.updateSettings({ maxPaymentSats: 200_000, dailyBudgetSats: 5000 });
    await expect(service.confirm(confirmId)).resolves.toMatchObject({ paidSats: 100 });
  });

  it('switching payments off while a boost is being paid stops the rest', async () => {
    const wallet = new MockWallet();
    const { service } = setup(undefined, { wallet });
    const { confirmId } = await service.prepareBoost(boost(500));
    wallet.slow = async () => { service.updateSettings({ enabled: false }); };
    const result = await service.confirm(confirmId);
    expect(wallet.calls).toHaveLength(1);
    expect(result.outcomes[1]).toMatchObject({ status: 'unpaid', note: NOTES.stopped });
  });

  it('invalidate() (a wallet added or removed) forgets what is waiting for confirmation', async () => {
    const { service, wallet } = setup();
    const { confirmId } = await service.prepareBoost(boost(100));
    service.invalidate();
    await expect(service.confirm(confirmId)).rejects.toThrow(PaymentRefused);
    expect(wallet.calls).toHaveLength(0);
  });
});

describe('paid, not paid, or not known', () => {
  it('gives back only what was certainly not paid; what may have gone stays counted, with a fixed message', async () => {
    const wallet = new MockWallet();
    wallet.failFor.add(PRODUCER);
    wallet.timeoutFor.add(HOST);
    const { service } = setup({ paymentsEnabled: true }, { budget: 1000, wallet });
    const result = await service.confirm((await service.prepareBoost(boost(500))).confirmId);
    expect(result).toMatchObject({ paidSats: 0, unknownSats: 450 });
    expect(result.outcomes).toEqual([
      { name: 'Host', address: HOST, sats: 450, status: 'unknown', note: NOTES.unknown },
      { name: 'Producer', address: PRODUCER, sats: 50, status: 'unpaid', note: NOTES.INSUFFICIENT_BALANCE },
    ]);
    expect(NOTES.unknown).toBe('Not sure this went through: check your wallet before trying again');
    // Host's 450 may have gone: still counted. Producer's 50 was refused: given back.
    expect(service.status().spentSats).toBe(450);
  });

  it('what may have gone is listed as unresolved and stays counted, past 24 hours, until the owner says', async () => {
    const wallet = new MockWallet();
    wallet.timeoutFor.add(HOST);
    const { service, advance } = setup({ paymentsEnabled: true }, { budget: 1000, wallet });
    await service.confirm((await service.prepareBoost(boost(500))).confirmId);
    const [item] = service.status().unresolved!;
    expect(item).toMatchObject({ name: 'Host', address: HOST, sats: 450 });
    advance(3 * 24 * 3600_000);
    expect(service.status().spentSats).toBe(450); // the producer's 50 aged out; this did not
    expect(() => service.resolve('nope', false)).toThrow();
    expect(() => service.resolve(item!.id, 'yes')).toThrow();
    // "It went through": counted as a payment from now, for 24 hours.
    service.resolve(item!.id, true);
    expect(service.status()).toMatchObject({ spentSats: 450, unresolved: [] });
    advance(24 * 3600_000 + 1);
    expect(service.status().spentSats).toBe(0);
  });

  it('"I checked my wallet: it didn’t go through" gives it back', async () => {
    const wallet = new MockWallet();
    wallet.timeoutFor.add(HOST);
    const { service } = setup({ paymentsEnabled: true }, { budget: 1000, wallet });
    await service.confirm((await service.prepareBoost(boost(500))).confirmId);
    service.resolve(service.status().unresolved![0]!.id, false);
    expect(service.status()).toMatchObject({ spentSats: 50, unresolved: [] });
  });

  it('the wallet client is told to stop: switched off between splits, it publishes nothing more', async () => {
    const wallet = new MockWallet();
    const { service } = setup(undefined, { wallet });
    const { confirmId } = await service.prepareBoost(boost(500));
    const seen: boolean[] = [];
    const pay = wallet.payKeysend.bind(wallet);
    wallet.payKeysend = (req, opts) => {
      // The service's check has passed; the switch-off lands while the client connects.
      if (req.pubkey === PRODUCER) service.updateSettings({ enabled: false });
      seen.push(opts.stillAllowed());
      return pay(req, opts);
    };
    const result = await service.confirm(confirmId);
    expect(seen).toEqual([true, false]);
    expect(wallet.calls.map((c) => c.pubkey)).toEqual([HOST]);
    expect(result.outcomes[1]).toMatchObject({ status: 'unpaid', note: NOTES.stopped });
  });

  it('a wallet error with no code we know, or a thrown non-payment error, is unknown, never "not sent"', async () => {
    const wallet = new MockWallet();
    const { service } = setup(undefined, { wallet });
    const { confirmId } = await service.prepareBoost(boost(500));
    let n = 0;
    wallet.slow = async () => { if (n++ === 0) throw new PaymentError('PAYMENT_FAILED: <script>route not found</script>', 'unknown'); throw new Error('socket hang up'); };
    const result = await service.confirm(confirmId);
    expect(result.outcomes.map((o) => o.status)).toEqual(['unknown', 'unknown']);
    expect(JSON.stringify(result)).not.toMatch(/script|route|socket/);
    expect(service.status().spentSats).toBe(500);
  });

  it('a request that never left the PC is not paid', async () => {
    const wallet = new MockWallet();
    const { service } = setup(undefined, { wallet });
    const { confirmId } = await service.prepareBoost(boost(100));
    wallet.slow = async () => { throw new PaymentError('no relay', 'not-sent'); };
    const result = await service.confirm(confirmId);
    expect(result.outcomes.every((o) => o.status === 'unpaid' && o.note === NOTES.notSent)).toBe(true);
    expect(service.status().spentSats).toBe(0);
  });
});

describe('daily budget', () => {
  it('a boost of the same episode: refused while one is being sent; shown on the review once it is done', async () => {
    const wallet = new MockWallet();
    const { service } = setup(undefined, { wallet });
    const first = await service.prepareBoost(boost(100));
    let release!: () => void;
    wallet.slow = () => new Promise<void>((r) => { release = r; });
    const sending = service.confirm(first.confirmId);
    await vi.waitFor(() => expect(wallet.calls).toHaveLength(1));
    // Reopened while it is being sent (Back, Home, a lost reply): no fresh Send.
    expect(service.recent(meta).attempts).toEqual([expect.objectContaining({ active: true, totalSats: 100 })]);
    await expect(service.prepareBoost(boost(100))).rejects.toThrow(/still being sent/);
    wallet.slow = null;
    release();
    await vi.waitFor(() => expect(wallet.calls).toHaveLength(2));
    await sending;
    const again = await service.prepareBoost(boost(100));
    expect(again.recent).toEqual([{ active: false, minutesAgo: 0, totalSats: 100, paidSats: 100, unknownSats: 0, unpaidSats: 0 }]);
    // Another episode: nothing to show.
    expect((await service.prepareBoost(boost(100, { meta: { ...meta, episodeGuid: 'other' } }))).recent).toBeUndefined();
  });

  it('a review made before another boost of the same episode began needs reviewing again', async () => {
    const { service, wallet } = setup();
    const first = await service.prepareBoost(boost(100));
    const second = await service.prepareBoost(boost(100)); // another screen, or the first one's reply lost
    await service.confirm(first.confirmId);
    await expect(service.confirm(second.confirmId)).rejects.toThrow(/boosted since that review/);
    expect(wallet.calls).toHaveLength(2); // only the first boost's two splits
    const third = await service.prepareBoost(boost(100));
    expect(third.recent).toHaveLength(1); // the new review shows it
    await expect(service.confirm(third.confirmId)).resolves.toMatchObject({ paidSats: 100 });
  });

  it('refuses a boost bigger than what is left today', async () => {
    const { service } = setup({ paymentsEnabled: true }, { budget: 300 });
    await expect(service.prepareBoost(boost(500))).rejects.toThrow(/budget/);
  });

  it('is enforced again at confirm time (two boosts prepared together)', async () => {
    const { service, wallet } = setup({ paymentsEnabled: true }, { budget: 1000 });
    const a = await service.prepareBoost(boost(700));
    const b = await service.prepareBoost(boost(700, { meta: { ...meta, episodeGuid: 'ep-2' } }));
    await service.confirm(a.confirmId);
    await expect(service.confirm(b.confirmId)).rejects.toThrow(/budget/);
    expect(wallet.calls.reduce((s, c) => s + c.amountMsats, 0)).toBe(700_000);
  });

  it('counts a payment for 24 hours from when it finished', async () => {
    const { service, advance } = setup({ paymentsEnabled: true }, { budget: 1000 });
    await service.confirm((await service.prepareBoost(boost(400))).confirmId);
    expect(service.status().spentSats).toBe(400);
    advance(24 * 3600_000 - 1);
    expect(service.status().spentSats).toBe(400);
    advance(1);
    expect(service.status().spentSats).toBe(0);
  });

  it('a payment still being made stays counted however long it takes, then 24 hours from its end', async () => {
    const wallet = new MockWallet();
    const { service, advance } = setup({ paymentsEnabled: true }, { budget: 1000, wallet });
    let release!: () => void;
    wallet.slow = () => new Promise<void>((r) => { release = r; });
    const paying = service.confirm((await service.prepareBoost(boost(100, { value: { ...value, recipients: [value.recipients[0]!] } }))).confirmId);
    await vi.waitFor(() => expect(wallet.calls).toHaveLength(1));
    advance(30 * 3600_000);
    expect(service.status().spentSats).toBe(100);
    release();
    await paying;
    advance(24 * 3600_000 - 1);
    expect(service.status().spentSats).toBe(100);
  });

  it('two payments of the same size at the same moment, for two episodes, are both counted (each has its own id)', async () => {
    const { service, store } = setup({ paymentsEnabled: true }, { budget: 1000 });
    const a = await service.prepareBoost(boost(100));
    const b = await service.prepareBoost(boost(100, { meta: { ...meta, episode: 'Another', episodeGuid: 'ep-2' } }));
    await Promise.all([service.confirm(a.confirmId), service.confirm(b.confirmId)]);
    expect(service.status().spentSats).toBe(200);
    expect(new Set(store.get().attempts.map((s) => s.id)).size).toBe(2);
  });

  it('keeps every boost that still counts, however many', () => {
    const attempts = Array.from({ length: 12_000 }, (_, i) => ({ id: `s${i}`, episodeKey: 'k', title: 't', startedAt: 1, doneAt: 5, splits: [{ name: 'n', address: 'a', account: null, sats: 1, ref: `r${i}`, status: 'paid', at: 5 }] }));
    expect(sanitise({ attempts }).attempts).toHaveLength(12_000);
  });

  it('settings cannot set a negative or absurd budget', () => {
    const { service } = setup();
    service.updateSettings({ dailyBudgetSats: -5 });
    service.updateSettings({ dailyBudgetSats: 5_000_000 });
    expect(service.status().dailyBudgetSats).toBe(1000);
    service.updateSettings({ dailyBudgetSats: 250 });
    expect(service.status().dailyBudgetSats).toBe(250);
  });

  it('refuses anything bigger than the largest payment allowed', async () => {
    const { service, wallet } = setup({ paymentsEnabled: true, maxPaymentSats: 200 }, { budget: 10_000 });
    await expect(service.prepareBoost(boost(500))).rejects.toThrow(/largest payment/);
    // Lowered between prepare and confirm: still refused, nothing paid, nothing counted.
    service.updateSettings({ maxPaymentSats: 1000 });
    const prepared = await service.prepareBoost(boost(500));
    service.updateSettings({ maxPaymentSats: 100 });
    await expect(service.confirm(prepared.confirmId)).rejects.toThrow(PaymentRefused); // the lower limit withdrew it
    expect(wallet.calls).toHaveLength(0);
    expect(service.status().spentSats).toBe(0);
  });
});

describe('Lightning addresses: the invoice is checked in full', () => {
  const now = () => WALL;
  const ask = (opts: Omit<Parameters<typeof fakeAddress>[0], 'now'>, msats = 100_000) => requestInvoice('host@example.com', msats, 'a long comment here', fakeAddress({ now, ...opts }).getJson, now);

  it('fetches an invoice for exactly this request, and cuts the comment to what it allows', async () => {
    const address = fakeAddress({ now });
    const got = await requestInvoice('host@example.com', 100_000, 'a long comment here', address.getJson, now);
    expect(got.invoice).toBe(address.issued[0]!.invoice);
    expect(got.decoded).toMatchObject({ amountMsats: 100_000, descriptionHash: sha256(METADATA), payee: TEST_NODE, paymentHash: address.issued[0]!.paymentHash });
    expect(got.expiresAt).toBe(Math.floor(WALL / 1000) * 1000 + 600_000);
    expect(address.urls).toEqual(['https://example.com/.well-known/lnurlp/host', 'https://example.com/cb?amount=100000&comment=a+long+com']);
  });

  it('refuses an invoice for another amount', async () => {
    await expect(ask({ invoice: (g) => ({ ...g, amount: '2u' }) })).rejects.toThrow(/amount does not match/);
    await expect(ask({ invoice: (g) => ({ ...g, amount: '' }) })).rejects.toThrow(/amount does not match/);
  });

  it('refuses an invoice whose description hash is not the metadata’s (another invoice passed off as this one)', async () => {
    await expect(ask({ invoice: (g) => ({ ...g, descriptionHash: sha256('[["text/plain","Something else"]]') }) })).rejects.toThrow(/description hash/);
    await expect(ask({ invoice: (g) => ({ ...g, descriptionHash: undefined }) })).rejects.toThrow(/description hash/);
  });

  it('refuses metadata that is missing', async () => {
    await expect(ask({ params: { metadata: undefined } })).rejects.toThrow(/not a pay request/);
  });

  it('the metadata must name this address and no other (LUD-16 identifier or email, case aside)', async () => {
    const plain = '["text/plain","Sats"]';
    // Another address on the same server: its invoice, correctly hashed, is still refused.
    await expect(ask({ metadata: () => metadataFor('alice@example.com') })).rejects.toThrow(/for someone else/);
    await expect(ask({ metadata: () => `[${plain}]` })).rejects.toThrow(/does not say who/);
    await expect(ask({ metadata: () => `[${plain},["text/identifier","host@example.com"],["text/email","bob@example.com"]]` })).rejects.toThrow(/for someone else/);
    await expect(ask({ metadata: () => `[${plain},["text/identifier","host@example.com.evil"]]` })).rejects.toThrow(/for someone else/);
    await expect(ask({ metadata: () => 'not json' })).rejects.toThrow(/could not be read/);
    await expect(ask({ metadata: () => '{"text/identifier":"host@example.com"}' })).rejects.toThrow(/could not be read/);
    await expect(ask({ metadata: () => `[${plain},["text/email","Host@Example.com"]]` })).resolves.toMatchObject({ decoded: { amountMsats: 100_000 } });
    await expect(ask({ metadata: () => `[${plain},["text/identifier","HOST@example.com"],["text/email","host@example.com"]]` })).resolves.toBeTruthy();
  });

  it('an invoice with no expiry field lasts BOLT 11’s hour; an expired one is refused', async () => {
    const got = await ask({ expiry: null });
    expect(got.expiresAt).toBe(Math.floor(WALL / 1000) * 1000 + 3600_000);
    await expect(ask({ expiry: null, invoice: (g) => ({ ...g, timestamp: g.timestamp - 3590 }) })).rejects.toThrow(/too little time left/);
    // Dated more than a minute ahead of this PC: refused; a little ahead is fine.
    await expect(ask({ invoice: (g) => ({ ...g, timestamp: g.timestamp + 61 }) })).rejects.toThrow(/dated in the future/);
    await expect(ask({ invoice: (g) => ({ ...g, timestamp: g.timestamp + 30 }) })).resolves.toBeTruthy();
    await expect(ask({ expiry: 20 })).rejects.toThrow(/too little time left/);
    await expect(ask({ invoice: (g) => ({ ...g, timestamp: g.timestamp - 3600 }) })).rejects.toThrow(/too little time left/);
  });

  it('refuses anything that is not a valid signed invoice', async () => {
    const corrupt = (pr: string) => `${pr.slice(0, -10)}${pr.at(-10) === 'q' ? 'p' : 'q'}${pr.slice(-9)}`;
    await expect(ask({ answer: (pr) => ({ pr: corrupt(pr) }) })).rejects.toThrow(/checksum|could not be read/i);
    await expect(ask({ answer: () => ({ pr: 'lnbc1u1pjexample' }) })).rejects.toThrow();
    // Signed by one node but naming another as the payee.
    await expect(ask({ invoice: (g) => ({ ...g, payee: `02${'1'.repeat(64)}` }) })).rejects.toThrow(/not signed by its payee/);
  });

  it('keeps to the recipient’s amounts, and wants https', async () => {
    await expect(ask({ params: { minSendable: 200_000 } })).rejects.toThrow(/takes 200 to/);
    await expect(ask({ params: { callback: 'http://example.com/cb' } })).rejects.toThrow(/not https/);
  });

  it('reads BOLT 11 amounts, only from valid invoices', () => {
    const t = Math.floor(WALL / 1000);
    expect(invoiceAmountMsats(signedInvoice({ amount: '2500u', timestamp: t, expiry: 60 }).invoice)).toBe(250_000_000);
    expect(invoiceAmountMsats(signedInvoice({ amount: '20m', timestamp: t, expiry: 60 }).invoice)).toBe(2_000_000_000);
    expect(invoiceAmountMsats(signedInvoice({ amount: '10n', timestamp: t, expiry: 60 }).invoice)).toBe(1000);
    expect(invoiceAmountMsats(signedInvoice({ amount: '', timestamp: t }).invoice)).toBeNull();
    expect(invoiceAmountMsats('lnbc2500u1pvjluez')).toBeNull();
    expect(invoiceAmountMsats('nonsense')).toBeNull();
    expect(() => decodeInvoice(signedInvoice({ amount: '1u', timestamp: t }).invoice.toUpperCase().replace(/^LNBC/, 'lnbc'))).toThrow();
  });
});

describe('boosts to Lightning addresses from the wallet', () => {
  it('the review fetches and checks the invoice; Send pays exactly that invoice', async () => {
    const { service, wallet, address } = setup();
    const prepared = await service.prepareBoost(boost(100, { value: byAddress }));
    expect(prepared.splits).toEqual([{ name: 'Host', address: 'host@example.com', sats: 100, type: 'lnaddress' }]);
    expect(address.issued).toHaveLength(1);
    expect(wallet.calls).toHaveLength(0);
    const result = await service.confirm(prepared.confirmId);
    expect(result.paidSats).toBe(100);
    expect(wallet.calls).toEqual([{ method: 'pay_invoice', amountMsats: 100_000, invoice: address.issued[0]!.invoice }]);
    expect(address.issued).toHaveLength(1); // nothing fetched after the review
  });

  it('a bad invoice stops the review: nothing is reserved or paid', async () => {
    const { service, wallet, getJson } = setup();
    getJson.mockImplementation(fakeAddress({ now: () => WALL, invoice: (g) => ({ ...g, descriptionHash: sha256('other') }) }).getJson);
    await expect(service.prepareBoost(boost(100, { value: byAddress }))).rejects.toThrow(/Host: .*description hash/);
    expect(wallet.calls).toHaveLength(0);
    expect(service.status().spentSats).toBe(0);
  });

  it('an invoice that runs out before Send needs a new review', async () => {
    const { service, wallet, advance } = setup(undefined, { expiry: 60 });
    const { confirmId } = await service.prepareBoost(boost(100, { value: byAddress }));
    advance(40_000);
    await expect(service.confirm(confirmId)).rejects.toThrow(/review the boost again/);
    expect(wallet.calls).toHaveLength(0);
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
