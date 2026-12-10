// The page built with QR boosts unlocked and the wallet still locked off (the first thing to
// ship): it offers QR codes only, never asks the server about a wallet, and has no way to add one.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: false, AUTO_STATUS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

const asked: string[] = [];
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  asked.push(`${init?.method ?? 'GET'} ${path.split('?')[0]}`);
  return new Response(JSON.stringify({ configured: true, enabled: true, walletLabel: 'x', keptIn: 'file', dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 }));
});

const { app } = await import('../src/lib/app.svelte.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const Settings = (await import('../src/ui/screens/Settings.svelte')).default;

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 100, fee: false }] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock) => ({ id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value }) as Episode;
const text = () => document.body.textContent ?? '';
let component: Record<string, unknown> | null = null;

beforeEach(() => {
  document.body.innerHTML = '';
  asked.length = 0;
  // Even if the page somehow believed a wallet was on, it must not offer one.
  app.wallet = { configured: true, enabled: true, walletLabel: 'x', keptIn: 'file', dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 };
});
afterEach(async () => { if (component) await unmount(component); component = null; });

function boost(value: ValueBlock) {
  const dialog = { kind: 'boost', episode: episode(value), show: undefined };
  component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
  flushSync();
}

describe('QR boosts unlocked, the wallet locked', () => {
  it('offers the QR code and nothing from a wallet', () => {
    boost(lnaddress);
    expect(document.querySelector('[data-key="boost-qr"]')).not.toBeNull();
    expect(document.querySelector('[data-key="boost-wallet"]')).toBeNull();
  });

  it('a keysend-only show says it can’t be boosted by QR, with no way to add a wallet', () => {
    boost(keysendOnly);
    expect(text()).toContain('This show can’t be boosted by QR code');
    expect(document.querySelector('[data-key="boost-add-wallet"]')).toBeNull();
  });

  it('Settings has no wallet section, and the server is never asked about a wallet', async () => {
    component = mount(Settings, { target: document.body });
    flushSync();
    await new Promise((r) => setTimeout(r, 20));
    expect(text()).not.toMatch(/Add wallet|Remove wallet|Daily budget/);
    await app.refreshWallet();
    await expect(app.prepareBoost({ sats: 100, value: lnaddress, meta: { podcast: '', episode: '', feedUrl: '' } })).rejects.toThrow(/cannot pay from a wallet/);
    expect(asked.filter((a) => /\/api\/(wallet|boost)/.test(a))).toEqual([]);
  });
});
