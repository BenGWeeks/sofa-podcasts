// The whole app, driven as the remote drives it. Sofa sends Back as Alt+Left: the browser goes
// back, but only if nothing in the app cancels the key. No server, signer, relay or microphone.
import { flushSync, mount, unmount } from 'svelte';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Signer } from '../src/lib/nostr/index.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
// No relay: pools only note what they are asked; the pairing codes shown are kept, to answer.
const codes = vi.hoisted(() => [] as string[]);
vi.mock('nostr-tools/pool', async (original) => ({ ...await original<object>(), SimplePool: (await import('./pairing-fakes.ts')).FakePool }));
vi.mock('nostr-tools/nip46', async (original) => {
  const real = await original<typeof import('nostr-tools/nip46')>();
  return { ...real, createNostrConnectURI: (p: Parameters<typeof real.createNostrConnectURI>[0]) => { const uri = real.createNostrConnectURI(p); codes.push(uri); return uri; } };
});
const { deliver, phoneAnswer } = await import('./pairing-fakes.ts');

const FEED = 'https://example.com/feed';
const item = (n: number) => `<item><title>Episode ${n}</title><guid>${n}</guid><pubDate>${new Date(Date.now() - n * 3_600_000).toUTCString()}</pubDate><description>Notes</description><podcast:chapters url="https://example.com/${n}.json"/><podcast:transcript url="https://example.com/${n}.vtt" type="text/vtt"/><enclosure url="https://example.com/${n}.mp3" type="audio/mpeg" length="1"/></item>`;
const RSS = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>The Show</title>${Array.from({ length: 45 }, (_, i) => item(i + 1)).join('')}</channel></rss>`;
const result = (n: number) => ({ feedUrl: `https://example.com/r${n}`, title: `Result ${n}`, author: 'Host', image: '', source: 'itunes' });

let chartsUp = false;
let dictated: AbortSignal[] = [];
const searches: string[] = [];
const json = (v: unknown) => new Response(JSON.stringify(v));
vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
  const url = new URL(path, 'http://app');
  const target = url.searchParams.get('url') ?? '';
  switch (url.pathname) {
    case '/api/config': return Promise.resolve(json({ discovery: 'itunes', sources: { apple: true, lightning: true }, nostrRelays: [], dictation: true, version: 't' }));
    case '/api/trending': return Promise.resolve(chartsUp ? json({ results: [1, 2, 3].map(result) }) : new Response('{"error":"x"}', { status: 502 }));
    case '/api/search': searches.push(url.searchParams.get('q')!); return Promise.resolve(json({ results: [1, 2, 3].map(result) }));
    case '/api/opml/local': return Promise.resolve(json({ folder: '/f', files: [] }));
    case '/api/fetch': return Promise.resolve(new Response(target.endsWith('.json') ? JSON.stringify({ chapters: [{ startTime: 0, title: 'A' }, { startTime: 9, title: 'B' }] }) : target.endsWith('.vtt') ? 'WEBVTT\n\n00:00.000 --> 00:09.000\nHello' : RSS));
    case '/api/dictate': return new Promise((_r, reject) => { dictated.push(init!.signal!); init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))); });
    default: return Promise.resolve(new Response('{}', { status: 404 }));
  }
});
// No relay is ever reached (Home's rows from Nostr need no key now): every connection fails at once.
vi.stubGlobal('WebSocket', class { readyState = 3; onerror: ((e: unknown) => void) | null = null; constructor() { queueMicrotask(() => this.onerror?.({})); } send() {} close() {} });
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
const rect = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
Element.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
Element.prototype.scrollTo = Element.prototype.scrollBy = () => undefined;
HTMLMediaElement.prototype.play = async () => undefined;
HTMLMediaElement.prototype.pause = HTMLMediaElement.prototype.load = () => undefined;

const { app } = await import('../src/lib/app.svelte.ts');
const App = (await import('../src/ui/App.svelte')).default;
let component: Record<string, unknown>;

const settle = async (ms = 80) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
/** Settle until `check` holds (the browser's history steps land late on a busy machine), up to 5 s. */
const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await settle(50); };
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.key ?? document.activeElement?.tagName;
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
function keydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
}
/** OK: a browser presses the focused button unless the key was cancelled. */
async function ok(repeat = false) {
  if (!keydown('Enter', { repeat }).defaultPrevented) (document.activeElement as HTMLElement).click();
  await settle();
}
/** The remote's Back. */
async function back() {
  keydown('Alt', { altKey: true });
  expect(keydown('ArrowLeft', { altKey: true }).defaultPrevented, `Alt+Left cancelled on ${app.router.current.screen.name}, ${String(focused())}`).toBe(false);
  history.back();
  await settle();
}
const where = () => [app.router.current.screen.name, app.router.dialogs.length];
async function openShow() { app.router.push({ name: 'show', feedUrl: FEED }); await settle(); }
async function openPlayer() { byKey('show-latest').click(); await settle(); }

beforeAll(async () => {
  component = mount(App, { target: document.body });
  await settle(300);
});
afterAll(() => unmount(component));
beforeEach(async () => {
  if (app.router.current.screen.name !== 'home' || app.router.stack.length > 1 || app.router.dialogs.length) {
    // Going to Home changes history at once (nothing comes later to wait for).
    app.router.openTab({ name: 'home' });
    await settle();
  }
  app.toasts = [];
  dictated = [];
});

describe('Back (Alt+Left) goes back one step, from everywhere', () => {
  it('from Settings, Library and Search to Home, and on Home asks Sofa for its home screen', async () => {
    for (const name of ['settings', 'library', 'search'] as const) {
      app.router.openTab({ name });
      await settle();
      expect(where()).toEqual([name, 0]);
      await back();
      expect(where()).toEqual(['home', 0]);
      expect(document.title).not.toContain('[sofa:home]');
    }
    await back();
    expect(document.title).toContain('[sofa:home]');
    expect(where()).toEqual(['home', 0]);
  });

  it('fast presses: a show, Home, a show again at once, then Back goes to Home (history keeps up)', async () => {
    /** OK on a button with no pause after it: the next press comes before the browser has caught up. */
    const press = (el: HTMLElement) => { el.focus(); if (!keydown('Enter').defaultPrevented) el.click(); flushSync(); };
    // Counted from here, not read from the title (an earlier test's may still be showing).
    const askedSofa = vi.spyOn(app.router, 'askSofaForHome');
    for (let round = 0; round < 3; round++) {
      await openShow();
      expect(where()).toEqual(['show', 0]);
      press(byKey('tab-home'));
      expect(where()).toEqual(['home', 0]);
      app.router.push({ name: 'show', feedUrl: FEED }); // a show's card, pressed at once
      flushSync();
      await back();
      await settle(150);
      expect(where(), `round ${round}`).toEqual(['home', 0]);
      expect(app.router.stack.length).toBe(1);
    }
    // And history still matches: Back from a show opened now goes Home, and then Sofa is asked.
    await openShow();
    await back();
    expect(where()).toEqual(['home', 0]);
    // The entries the tab changes left below are below the root: Back asks Sofa, and stays Home.
    expect(askedSofa).not.toHaveBeenCalled();
    await back();
    expect(askedSofa).toHaveBeenCalledTimes(1);
    expect(where()).toEqual(['home', 0]);
    askedSofa.mockRestore();
  });

  it('through transcript, chapters, Now playing (also on the progress bar) and the show, without skipping or pausing', async () => {
    await openShow();
    await openPlayer();
    const skip = vi.spyOn(app.player, 'skip');
    for (const name of ['transcript', 'chapters'] as const) {
      app.router.push({ name });
      await settle();
      expect(where()).toEqual([name, 0]);
      await back();
      expect(where()).toEqual(['player', 0]);
    }
    byKey('np-scrub').focus();
    expect(keydown('ArrowLeft').defaultPrevented).toBe(true); // the arrow alone does skip
    expect(skip).toHaveBeenCalledTimes(1);
    await back();
    expect(skip).toHaveBeenCalledTimes(1);
    expect(where()).toEqual(['show', 0]);
    await back();
    expect(where()).toEqual(['home', 0]);
  });

  it('closes a dialog first: notes, share, confirm, keyboard', async () => {
    await openShow();
    const episode = app.library.episodes[FEED]![0]!, show = app.library.show(FEED);
    const noop = () => undefined;
    for (const dialog of [{ kind: 'episode', episode, show }, { kind: 'share', episode, show, pairing: app.pairing }, { kind: 'confirm', title: 'Sure?', body: '', confirmLabel: 'Yes', onConfirm: noop }, { kind: 'keyboard', title: 'Type', onSubmit: noop }] as const) {
      app.router.openDialog(dialog);
      await settle();
      if (dialog.kind === 'episode') document.querySelector<HTMLElement>('.notes')!.focus();
      expect(where()).toEqual(['show', 1]);
      await back();
      expect(where(), dialog.kind).toEqual(['show', 0]);
    }
  });

  it.each([['ArrowLeft', { altKey: true }], ['ArrowRight', { altKey: true }], ['ArrowUp', { ctrlKey: true }], ['ArrowDown', { metaKey: true }]])('%s with %o is left to the browser and Sofa', (key, init) => {
    const before = focused();
    expect(keydown(key, init).defaultPrevented).toBe(false);
    expect(focused()).toBe(before);
  });
});

describe('the remote’s 0 key opens Now Playing', () => {
  const zero = (code = 'Digit0') => keydown('0', { code });

  it('from a show and from Home, with an episode loaded (either 0 key); on Now Playing it does nothing', async () => {
    await openShow();
    await openPlayer();
    await back();
    expect(where()).toEqual(['show', 0]);
    expect(zero().defaultPrevented).toBe(true);
    await settle();
    expect(where()).toEqual(['player', 0]);
    // On Now Playing itself: nothing (no second Now Playing stacked).
    const depth = app.router.stack.length;
    expect(zero().defaultPrevented).toBe(false);
    await settle();
    expect(app.router.stack.length).toBe(depth);
    app.router.openTab({ name: 'home' });
    await settle(200);
    expect(zero('Numpad0').defaultPrevented).toBe(true);
    await settle();
    expect(where()).toEqual(['player', 0]);
  });

  it('on Search: types a 0 in the keyboard; opens Now Playing from a result, a tab or the bar', async () => {
    await openShow();
    await openPlayer();
    app.router.openTab({ name: 'search' });
    await settle(200);
    const field = () => document.querySelector('.kb .field')!.textContent!.trim();
    // In the keyboard: a 0 is typed.
    byKey('search-1-0').focus();
    expect(zero().defaultPrevented).toBe(true);
    await settle();
    expect(where()).toEqual(['search', 0]);
    expect(field()).toBe('0');
    keydown('Backspace');
    for (const c of 'rome') keydown(c);
    keydown('Enter');
    await settle();
    // Away from it: Now Playing, and the words stay as they were.
    for (const key of ['res-https://example.com/r2', 'tab-home', 'mini-stop']) {
      byKey(key).focus();
      expect(zero().defaultPrevented, key).toBe(true);
      await settle();
      expect(where(), key).toEqual(['player', 0]);
      await back();
      expect(where(), key).toEqual(['search', 0]);
      expect(field(), key).toBe('rome');
    }
  });

  it('is a 0 while typing, does nothing with a dialog open, or with nothing loaded', async () => {
    await openShow();
    await openPlayer();
    await back();
    // Typing: an input on the page.
    const input = document.createElement('input');
    document.querySelector('main')!.append(input);
    input.focus();
    expect(zero().defaultPrevented).toBe(false);
    await settle();
    expect(where()).toEqual(['show', 0]);
    input.remove();
    // A dialog open (Share), the focus in it.
    app.router.openDialog({ kind: 'share', episode: app.library.episodes[FEED]![0]!, show: app.library.show(FEED), pairing: app.pairing });
    await settle();
    expect(zero().defaultPrevented).toBe(false);
    await settle();
    expect(where()).toEqual(['show', 1]);
    await back();
    // Nothing loaded.
    app.player.stop();
    await settle();
    byKey('show-latest').focus();
    expect(zero().defaultPrevented).toBe(false);
    await settle();
    expect(where()).toEqual(['show', 0]);
  });
});

describe('the microphone, with OK held, let go and pressed', () => {
  it('one request a press; Cancel is not pressed by the same hold; Back tells Sofa at once', async () => {
    byKey('tab-search').click();
    await settle();
    expect(focused()).toBe('search-mic');
    await ok();
    for (let i = 0; i < 5; i++) await ok(true);
    expect(dictated).toHaveLength(1);
    expect(where()).toEqual(['search', 1]);
    await ok(); // a fresh press is Cancel
    expect(dictated[0]!.aborted).toBe(true);
    expect(where()).toEqual(['search', 0]);
    await ok();
    expect(dictated).toHaveLength(2);
    // The request is stopped by the key itself, before the browser has gone back.
    keydown('ArrowLeft', { altKey: true });
    expect(dictated[1]!.aborted).toBe(true);
    history.back();
    await settle();
    expect(where()).toEqual(['search', 0]);
    expect(app.toasts).toHaveLength(0);
  });
});

describe('Share and Back', () => {
  const saved = { clientSecret: '1'.repeat(64), bunker: { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey: '3'.repeat(64) };
  it('Back stops the post the moment it is pressed, not when the browser has gone back', async () => {
    await openShow();
    const signEvent = vi.fn<Signer['signEvent']>(() => new Promise(() => undefined));
    app.nostr.adopt({ getPublicKey: async () => saved.userPubkey, signEvent }, saved);
    app.nostr.approve();
    app.nostrChanged();
    app.router.openDialog({ kind: 'share', episode: app.library.episodes[FEED]![0]!, show: app.library.show(FEED), pairing: app.pairing });
    await settle();
    document.querySelector<HTMLElement>('[role=dialog] .primary')!.click();
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
    keydown('ArrowLeft', { altKey: true });
    await settle(); // the browser has not gone back yet
    expect(where()).toEqual(['show', 1]);
    expect(app.toasts).toMatchObject([{ text: 'Not posted' }]);
    history.back();
    await settle();
    expect(where()).toEqual(['show', 0]);
    app.unpairNostr();
  });
});

describe('Pairing and Back', () => {
  // Pairing listens on a relay (faked: the pool only notes it); the rest of the app reads none.
  beforeEach(() => { app.config.nostrRelays = ['wss://relay.example.com']; });
  afterEach(() => { app.config.nostrRelays = []; });
  const saved = { clientSecret: '1'.repeat(64), bunker: { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey: '3'.repeat(64) };
  it('once Back is pressed, a phone that answers late pairs nothing and closes nothing; before, it does', async () => {
    const { BunkerSigner } = await import('nostr-tools/nip46');
    const answers: (() => void)[] = [], close = vi.fn(async () => {});
    const fake = () => ({ bp: { ...saved.bunker }, close, connect: async () => undefined, getPublicKey: () => new Promise<string>((r) => { answers.push(() => r(saved.userPubkey)); }) }) as never;
    const spies = [vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation(fake)];
    app.router.openTab({ name: 'settings' });
    await settle();
    // The QR code shown, and the phone's answer to it: then only its account key is awaited.
    const pair = async () => { app.router.openDialog({ kind: 'pair', pairing: app.pairing }); await settle(); deliver(phoneAnswer(codes.at(-1)!)); await settle(); };
    const useBunker = async () => {
      Array.from(document.querySelectorAll<HTMLElement>('[role=dialog] button')).find((b) => b.textContent!.includes('bunker'))!.click();
      await settle();
      // Pasted into the keyboard, then its Connect key: as on the TV.
      const paste = Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { getData: () => `bunker://${saved.bunker.pubkey}?relay=wss%3A%2F%2Frelay.example.com` } });
      window.dispatchEvent(paste);
      await settle();
      document.querySelector<HTMLElement>('[data-key="dlg-submit"]')!.click();
      await settle();
    };
    // The QR code, then Back, then something else is open when the phone answers.
    await pair();
    keydown('ArrowLeft', { altKey: true });
    expect(app.router.dialogs).toHaveLength(1); // the browser has not gone back yet
    answers.at(-1)!();
    history.back();
    await settle();
    app.router.openDialog({ kind: 'confirm', title: 'Sure?', body: '', confirmLabel: 'Yes', onConfirm: () => undefined });
    await settle();
    expect(app.nostrPaired).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(where()).toEqual(['settings', 1]);
    await back();
    // A typed address: Back leaves the keyboard and gives up that attempt, not the QR code under it.
    await pair();
    await useBunker();
    expect(where()).toEqual(['settings', 2]);
    await back();
    expect(close).toHaveBeenCalledTimes(2);
    answers.at(-1)!();
    await settle();
    expect(app.nostrPaired).toBe(false);
    expect(where()).toEqual(['settings', 1]);
    expect(app.toasts).toHaveLength(0);
    answers.at(-2)!(); // the QR code's
    await until(() => app.router.dialogs.length === 0); // adopted, then closed (after the app has seen it)
    expect(app.nostrPaired).toBe(true);
    expect(where()).toEqual(['settings', 0]);
    app.unpairNostr();
    for (const spy of spies) spy.mockRestore();
  });
});

describe('A pairing started under one account', () => {
  // Pairing listens on a relay (faked: the pool only notes it); the rest of the app reads none.
  beforeEach(() => { app.config.nostrRelays = ['wss://relay.example.com']; });
  afterEach(() => { app.config.nostrRelays = []; });
  const OTHER = { clientSecret: 'f'.repeat(64), bunker: { pubkey: 'e'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey: 'd'.repeat(64) };
  it('another window paired meanwhile (its storage event not here yet): the phone’s answer is dropped, its signer closed, said once', async () => {
    const { BunkerSigner } = await import('nostr-tools/nip46');
    const { NOSTR_KEY } = await import('../src/lib/nostr/index.ts');
    let answer = () => {};
    const close = vi.fn(async () => {});
    const spy = vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation(() => ({ bp: { ...OTHER.bunker }, close, connect: async () => undefined, getPublicKey: () => new Promise<string>((r) => { answer = () => r('c'.repeat(64)); }) }) as never);
    app.router.openTab({ name: 'settings' });
    await settle();
    app.toasts = [];
    app.router.openDialog({ kind: 'pair', pairing: app.pairing });
    await settle();
    deliver(phoneAnswer(codes.at(-1)!));
    await settle();
    localStorage.setItem(NOSTR_KEY, JSON.stringify({ session: OTHER, settings: { approvedAt: null, shareStatus: false } }));
    answer();
    await until(() => app.router.dialogs.length === 0);
    expect(app.nostr.session?.userPubkey).toBe(OTHER.userPubkey); // theirs, kept
    expect(close).toHaveBeenCalledTimes(1); // ours, dropped
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.toasts.map((t) => t.text)).toEqual(['Signed-in account changed']);
    app.unpairNostr();
    spy.mockRestore();
  });

  it('paired here: one toast (Signed in as …), the dialog closed once, posting to be allowed again', async () => {
    const { BunkerSigner } = await import('nostr-tools/nip46');
    let answer = () => {};
    const spy = vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation(() => ({ bp: { ...OTHER.bunker }, close: async () => {}, connect: async () => undefined, getPublicKey: () => new Promise<string>((r) => { answer = () => r('c'.repeat(64)); }) }) as never);
    app.router.openTab({ name: 'settings' });
    await settle();
    app.toasts = [];
    const backs = vi.spyOn(history, 'back'), goes = vi.spyOn(history, 'go');
    app.router.openDialog({ kind: 'pair', pairing: app.pairing });
    await settle();
    deliver(phoneAnswer(codes.at(-1)!));
    await settle();
    answer();
    await settle();
    expect(app.nostr.session?.userPubkey).toBe('c'.repeat(64));
    expect(app.nostr.approved).toBe(false);
    expect(app.toasts.map((t) => t.text)).toEqual([expect.stringMatching(/^Signed in as npub1/)]);
    expect(backs.mock.calls.length + goes.mock.calls.length).toBe(1);
    backs.mockRestore(); goes.mockRestore();
    app.unpairNostr();
    spy.mockRestore();
  });
});

describe('The pairing screen', () => {
  // Pairing listens on a relay (faked: the pool only notes it); the rest of the app reads none.
  beforeEach(() => { app.config.nostrRelays = ['wss://relay.example.com']; });
  afterEach(() => { app.config.nostrRelays = []; });
  const POINTER = { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null };
  type Captured = { onauth?: (url: string) => void; answer: () => void; fail: (e: Error) => void; close: ReturnType<typeof vi.fn> };
  async function withFakeSigners(run: (made: Captured[]) => Promise<void>) {
    const { BunkerSigner } = await import('nostr-tools/nip46');
    const made: Captured[] = [];
    const spy = vi.spyOn(BunkerSigner, 'fromBunker').mockImplementation((_sk, _bp, params) => {
      const c: Captured = { onauth: params?.onauth, answer: () => {}, fail: () => {}, close: vi.fn(async () => {}) };
      made.push(c);
      return { bp: { ...POINTER }, close: c.close, connect: async () => undefined, getPublicKey: () => new Promise<string>((r, j) => { c.answer = () => r('c'.repeat(64)); c.fail = j; }) } as never;
    });
    app.router.openTab({ name: 'settings' });
    await settle();
    app.toasts = [];
    try { await run(made); } finally {
      while (app.router.dialogs.length) { history.back(); await settle(); }
      if (app.nostrPaired) app.unpairNostr();
      spy.mockRestore();
    }
  }
  const text = () => document.querySelector('[role=dialog]')?.textContent ?? '';

  it('the browser’s own Back from the bunker keyboard gives that attempt up: its signer closed, nothing paired', async () => {
    await withFakeSigners(async (made) => {
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      Array.from(document.querySelectorAll<HTMLElement>('[role=dialog] button')).find((b) => b.textContent!.includes('bunker'))!.click();
      await settle();
      window.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { getData: () => `bunker://${POINTER.pubkey}?relay=wss%3A%2F%2Frelay.example.com` } }));
      await settle();
      document.querySelector<HTMLElement>('[data-key="dlg-submit"]')!.click();
      await settle();
      expect(made).toHaveLength(1);
      history.back(); // no key: the browser's Back alone
      await until(() => app.router.dialogs.length === 1);
      expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['pair']);
      expect(made[0]!.close).toHaveBeenCalledTimes(1);
      made[0]!.answer();
      await settle();
      expect(app.nostrPaired).toBe(false);
      expect(app.toasts).toEqual([]);
    });
  });

  it('a typed bunker answered by a fifth account: refused, its signer closed, and nowhere new to go (as with the QR code)', async () => {
    await withFakeSigners(async (made) => {
      const fake = (pubkey: string) => ({ getPublicKey: async () => pubkey, signEvent: vi.fn(), close: vi.fn(async () => {}) }) as never;
      for (const n of ['1', '2', '3', '4']) app.adoptPairing(fake(n.repeat(64)), { clientSecret: n.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: n.repeat(64) });
      app.router.openTab({ name: 'home' });
      await settle();
      app.router.openDialog({ kind: 'pair', pairing: app.pairing, again: '4'.repeat(64) });
      await settle();
      Array.from(document.querySelectorAll<HTMLElement>('[role=dialog] button')).find((b) => b.textContent!.includes('bunker'))!.click();
      await settle();
      window.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { getData: () => `bunker://${POINTER.pubkey}?relay=wss%3A%2F%2Frelay.example.com` } }));
      await settle();
      document.querySelector<HTMLElement>('[data-key="dlg-submit"]')!.click();
      await settle();
      made[0]!.answer(); // 'c'…: a fifth account
      await settle(100);
      expect(app.nostrAccounts).toHaveLength(4);
      expect(made[0]!.close).toHaveBeenCalled();
      expect(app.toasts.map((t) => t.text)).toContain('Sofa Podcasts keeps up to 4 accounts. Sign out of one to add another.');
      expect(app.router.current.screen.name).toBe('home'); // not taken to Settings
      expect(app.router.dialogs).toHaveLength(0);
      while (app.nostrPaired) app.unpairNostr();
    });
  });

  it('every relay closed: Try again shows at once', async () => {
    await withFakeSigners(async () => {
      const { FakePool } = await import('./pairing-fakes.ts');
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      expect(text()).not.toContain('Try again');
      const sub = FakePool.made.at(-1)!.subs.at(-1)!;
      sub.params.onclose!(sub.relays.map((url) => ({ url, reason: 'connection failed' })));
      await settle();
      expect(text()).toContain('Try again');
    });
  });

  it('says what it asks to sign: notes, zap requests only with zaps, never statuses (Now listening is locked off)', async () => {
    const { ZAPS } = await import('../shared/features.ts');
    await withFakeSigners(async () => {
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      expect(text()).toContain(ZAPS ? 'asks only to sign notes and zap requests.' : 'asks only to sign notes.');
      expect(text().toLowerCase()).not.toContain('now listening');
    });
  });

  it('Try again starts over: the scan instructions back, the failure gone', async () => {
    await withFakeSigners(async () => {
      const { FakePool } = await import('./pairing-fakes.ts');
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      const sub = FakePool.made.at(-1)!.subs.at(-1)!;
      sub.params.onclose!(sub.relays.map((url) => ({ url, reason: 'connection failed' })));
      await settle();
      expect(text()).toContain('No answer from a signer');
      Array.from(document.querySelectorAll<HTMLElement>('[role=dialog] button')).find((b) => b.textContent === 'Try again')!.click();
      await settle();
      expect(text()).toContain('Scan this with your signer app');
      expect(text()).not.toContain('No answer from a signer');
      expect(text()).not.toContain('Try again');
    });
  });

  it('a pasted bunker’s approval page is shown on its keyboard (the dialog on top), and goes when that attempt does', async () => {
    await withFakeSigners(async (made) => {
      const top = () => [...document.querySelectorAll('[role=dialog]')].at(-1)!;
      const under = () => [...document.querySelectorAll('[role=dialog]')].at(-2);
      const paste = async () => {
        Array.from(document.querySelectorAll<HTMLElement>('[role=dialog] button')).find((b) => b.textContent!.includes('bunker'))!.click();
        await settle();
        window.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { getData: () => `bunker://${POINTER.pubkey}?relay=wss%3A%2F%2Frelay.example.com` } }));
        await settle();
        document.querySelector<HTMLElement>('[data-key="dlg-submit"]')!.click();
        await settle();
      };
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      await paste();
      made.at(-1)!.onauth!('https://nsec.app/approve?token=abc');
      await settle();
      expect(top().textContent).toContain('Approve on your phone');
      expect(top().querySelectorAll('svg[aria-label="QR code"]')).toHaveLength(1);
      expect(under()!.textContent).not.toContain('Approve on your phone');
      // Back (the browser's own): the attempt ends, and nothing is left asking for approval.
      history.back();
      await until(() => app.router.dialogs.length === 1);
      expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['pair']);
      expect(top().textContent).not.toContain('Approve on your phone');
      // Again, and the attempt fails: the keyboard's approval goes with it.
      await paste();
      made.at(-1)!.onauth!('https://nsec.app/approve?token=def');
      await settle();
      expect(top().textContent).toContain('Approve on your phone');
      made.at(-1)!.fail(new Error('The signer said no'));
      await settle();
      expect(top().textContent).not.toContain('Approve on your phone');
      expect(app.toasts.map((t) => t.text)).toContain('The signer said no');
    });
  });

  it('a signer that asks for approval on its page: its address as a QR code, and Approve on your phone; https only', async () => {
    await withFakeSigners(async (made) => {
      app.router.openDialog({ kind: 'pair', pairing: app.pairing });
      await settle();
      deliver(phoneAnswer(codes.at(-1)!));
      await settle();
      expect(made[0]!.onauth).toBeTypeOf('function');
      made[0]!.onauth!('http://nsec.app/approve'); // not https: not shown
      await settle();
      expect(text()).not.toContain('Approve on your phone');
      made[0]!.onauth!('https://nsec.app/approve?token=abc');
      await settle();
      expect(text()).toContain('Approve on your phone');
      expect(text()).toContain('nsec.app');
      expect(document.querySelectorAll('[role=dialog] svg[aria-label="QR code"]')).toHaveLength(1);
      made[0]!.answer();
      await settle();
      expect(app.nostrPaired).toBe(true);
    });
  });
});

describe('the focus is never lost', () => {
  it('Back from a search result: the same words, results and result, without searching again', async () => {
    app.router.openTab({ name: 'search' });
    await settle();
    for (const c of 'rome') keydown(c);
    keydown('Enter');
    await settle();
    expect(focused()).toBe('res-https://example.com/r1');
    byKey('res-https://example.com/r2').focus();
    const before = searches.length;
    await ok();
    expect(where()).toEqual(['show', 0]);
    await back();
    expect(where()).toEqual(['search', 0]);
    expect(focused()).toBe('res-https://example.com/r2');
    expect(document.querySelector('.field')!.textContent).toContain('rome');
    expect(searches).toHaveLength(before);
  });

  it('when Share settles, Done has the focus', async () => {
    const saved = { clientSecret: '1'.repeat(64), bunker: { pubkey: '2'.repeat(64), relays: ['wss://relay.example.com'], secret: null }, userPubkey: '3'.repeat(64) };
    let refuse = (_e: Error) => {};
    app.nostr.adopt({ getPublicKey: async () => saved.userPubkey, signEvent: () => new Promise((_r, reject) => { refuse = reject; }) }, saved);
    app.nostr.approve();
    app.nostrChanged();
    await openShow();
    app.router.openDialog({ kind: 'share', episode: app.library.episodes[FEED]![0]!, show: app.library.show(FEED), pairing: app.pairing });
    await settle();
    document.querySelector<HTMLElement>('[role=dialog] .primary')!.focus();
    await ok();
    refuse(new Error('Refused'));
    await settle();
    expect(document.activeElement!.textContent).toBe('Done');
    await ok();
    expect(where()).toEqual(['show', 0]);
    app.unpairNostr();
  });

  it('Subscribe keeps the focus while it saves', async () => {
    await openShow();
    byKey('show-sub').focus();
    (document.activeElement as HTMLElement).click();
    flushSync();
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
    await settle();
    expect(focused()).toBe('show-sub');
    expect(app.library.isSubscribed(FEED)).toBe(true);
  });

  it('Show more goes to the first of the new episodes, on a show and on Home, also when it was the last time', async () => {
    await openShow();
    const id = (n: number) => `ep-play-${FEED}\u0001${n}`;
    for (const first of [21, 41]) {
      byKey('show-more').focus();
      await ok();
      expect(focused()).toBe(id(first));
    }
    expect(byKey('show-more')).toBeNull();
    // Play one of those, and Back: still there, with the focus.
    await ok();
    expect(where()).toEqual(['player', 0]);
    await back();
    await vi.waitFor(() => expect(focused()).toBe(id(41))); // a long list takes a moment
    await back();
    byKey('home-more').focus();
    await ok();
    expect(focused()).toBe(id(4));
    await ok();
    await back();
    await vi.waitFor(() => expect(focused()).toBe(id(4)));
  });

  it('Back to something that has gone starts on the page, not on the Home tab', async () => {
    await openShow();
    (document.activeElement as HTMLElement).blur(); // left with nothing focused
    app.router.push({ name: 'settings' } as never);
    await settle();
    await back();
    expect(where()).toEqual(['show', 0]);
    expect(focused()).toBe('show-latest');
  });

  it('during a chart outage the button stays put while the charts are asked for again; then the first show has the focus', async () => {
    await app.library.unsubscribe(FEED);
    app.library.progress = {};
    const { charts, CHART_RETRY_MS } = await import('../src/lib/charts.svelte.ts');
    expect(CHART_RETRY_MS).toBe(10_000);
    app.router.openTab({ name: 'search' });
    await settle();
    app.router.openTab({ name: 'home' });
    await settle();
    const button = byKey('home-retry');
    expect(document.activeElement).toBe(button);
    await charts.refresh(); // what the timer does
    await settle();
    expect(document.activeElement).toBe(button);
    chartsUp = true;
    await charts.refresh();
    await settle(150);
    expect(String(focused())).toMatch(/^home-top-/);
  });
});
