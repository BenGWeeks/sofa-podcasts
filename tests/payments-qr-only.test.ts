// The page built with QR boosts unlocked and the wallet still locked off (the first thing to
// ship): it offers QR codes only, never asks the server about a wallet, and has no way to add one.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';
import { EPISODE_ID, feedXml } from './value-feed.ts';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: false, AUTO_STATUS: false, ZAPS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

const asked: string[] = [];
/** The feed the boost dialog reads again when it opens (it pays only from that). */
let feed = '';
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  asked.push(`${init?.method ?? 'GET'} ${path.split('?')[0]}`);
  if (path.startsWith('/api/payment-details')) return new Response(feed, { headers: { 'x-final-url': 'https://example.com/feed' } });
  return new Response(JSON.stringify({ configured: true, enabled: true, walletLabel: 'x', keptIn: 'file', dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 }));
});

const { app } = await import('../src/lib/app.svelte.ts');
const { TipFeeds } = await import('../src/lib/feed/tip-feeds.ts');
const { memoryKV } = await import('../src/lib/kv.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const Settings = (await import('../src/ui/screens/Settings.svelte')).default;
const { parseFeed } = await import('../src/lib/feed/parse.ts');

const lnaddress: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: 'alice@pay.example.com', split: 100, fee: false }] };
const keysendOnly: ValueBlock = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Host', type: 'node', address: `02${'a'.repeat(64)}`, split: 100, fee: false }] };
const episode = (value: ValueBlock | undefined) => ({ id: EPISODE_ID, showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value }) as Episode;
const text = () => document.body.textContent ?? '';
let component: Record<string, unknown> | null = null;

beforeEach(async () => {
  document.body.innerHTML = '';
  asked.length = 0;
  // Even if the page somehow believed a wallet was on, it must not offer one.
  app.wallet = { configured: true, enabled: true, walletLabel: 'x', keptIn: 'file', dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 };
});
afterEach(async () => { if (component) await unmount(component); component = null; });

/** Boost, with `value` saved on the episode and in the feed it reads again (or the feed given). */
async function boost(value: ValueBlock | undefined, feedNow = feedXml(value), show?: unknown) {
  feed = feedNow;
  // The owner confirmed this show's feed for tips (in Boost).
  app.tipFeeds = new TipFeeds(memoryKV());
  await app.tipFeeds.confirm('https://example.com/feed', { finalUrl: 'https://example.com/feed' }, await app.tipFeeds.get('https://example.com/feed'));
  const dialog = { kind: 'boost', episode: episode(value), show: show ?? { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show' } };
  component = mount(BoostDialog, { target: document.body, props: { dialog: dialog as never } });
  flushSync();
  await vi.waitFor(() => { flushSync(); if (text().includes('Checking payment details')) throw new Error('still checking'); });
}

describe('QR boosts unlocked, the wallet locked', () => {
  it('offers the QR code and nothing from a wallet', async () => {
    await boost(lnaddress);
    expect(document.querySelector('[data-key="boost-qr"]')).not.toBeNull();
    expect(document.querySelector('[data-key="boost-wallet"]')).toBeNull();
  });

  // The reviewer's guest: its own node, with a routing key but no account value (can't be paid as written).
  const NODE = `02${'a'.repeat(64)}`;
  const GUEST = `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" customKey="696969" split="100"/></podcast:value>`;
  const HOST: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Host', type: 'lnaddress', address: 'host@pay.example.com', split: 100, fee: false }] };
  const SHOW = { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', value: HOST };
  const noCode = async () => {
    expect(text()).toContain('This episode’s payment details can’t be used');
    expect(document.querySelector('[data-key="boost-qr"]')).toBeNull();
    expect(text()).not.toContain('host@pay.example.com');
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.filter((a) => a.includes('/api/qr'))).toEqual([]);
  };

  it('a guest episode whose own block can’t be used gets no code: never one for the show instead', async () => {
    await boost(undefined, feedXml(GUEST, HOST), SHOW);
    await noCode();
  });

  it('saved with the show’s address (by an older version, or before the guest was added): the feed read again stops it', async () => {
    await boost(HOST, feedXml(GUEST, HOST), SHOW);
    await noCode();
  });

  it('a guest block with method="keysend" and no type stops it too', async () => {
    await boost(undefined, feedXml(`<podcast:value method="keysend"><podcast:valueRecipient name="Guest" type="node" address="${NODE}" split="100"/></podcast:value>`, HOST), SHOW);
    await noCode();
  });

  it('an entity XML doesn’t know in the show title (not well-formed): no code at all (the guest’s block can’t be read for sure)', async () => {
    await boost(undefined, feedXml(GUEST, HOST).replace('<title>Show</title>', '<title>Tom&nbsp;Jerry</title>'), SHOW);
    expect(text()).toContain('Couldn’t check this episode’s payment details. Try again.');
    expect(document.querySelector('[data-key="boost-qr"]')).toBeNull();
    expect(asked.filter((x) => x.includes('/api/qr'))).toEqual([]);
  });

  // The reviewer's two HIGH cases, in QR-only mode.
  const OTHER = `<podcast:value type="lightning" method="lnaddress"><podcast:valueRecipient name="Other" type="lnaddress" address="other@pay.example.com" split="100"/></podcast:value>`;
  const noTip = async () => {
    expect(text()).toContain('This episode can’t be tipped from here.');
    expect(document.querySelector('[data-key="boost-qr"]')).toBeNull();
    expect(text()).not.toContain('other@pay.example.com');
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.filter((x) => x.includes('/api/qr'))).toEqual([]);
  };

  it('HIGH: an episode known by its audio address can’t borrow a replacement’s URL-shaped guid', async () => {
    const URL_GUID = 'https://example.com/7.mp3';
    feed = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><item><title>Replacement</title><guid>${URL_GUID}</guid><enclosure url="https://example.com/8.mp3" type="audio/mpeg"/>${OTHER}</item></channel></rss>`;
    const saved = { ...episode(lnaddress), guid: URL_GUID, enclosure: { url: URL_GUID, type: 'audio/mpeg', length: 1 } };
    component = mount(BoostDialog, { target: document.body, props: { dialog: { kind: 'boost', episode: saved, show: undefined } as never } });
    flushSync();
    await vi.waitFor(() => { flushSync(); if (text().includes('Checking payment details')) throw new Error('still checking'); });
    await noTip();
  });

  it('HIGH: a guid the library read leniently (XHTML, GUID) can’t pick another item with that real guid', async () => {
    for (const lenient of ['<h:guid xmlns:h="http://www.w3.org/1999/xhtml">e</h:guid>', '<GUID>e</GUID>']) {
      await boost(lnaddress, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><item><title>One</title>${lenient}<enclosure url="https://example.com/1.mp3" type="audio/mpeg"/></item><item><title>Other</title><guid>e</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg"/>${OTHER}</item></channel></rss>`);
      await noTip();
      await unmount(component!);
      component = null;
    }
  });

  it('a keysend-only show says it can’t be boosted by QR, with no way to add a wallet', async () => {
    await boost(keysendOnly);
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
