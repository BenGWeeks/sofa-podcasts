// The header's account control, in the whole app, driven with the remote's keys. A pretend
// signer and a pretend relay reader: nothing here reaches a signer or a relay.
import { flushSync, mount, unmount } from 'svelte';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { RelayReader, SavedSession, Signer } from '../src/lib/nostr/index.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
// Pairing shows a QR code and waits: the phone never answers here.
const pairings: { cancel: ReturnType<typeof vi.fn> }[] = [];
vi.mock('../src/lib/nostr/signer.ts', async (original) => ({
  ...(await original<object>()),
  startPairing: () => { const p = { uri: 'nostrconnect://' + 'a'.repeat(64) + '?relay=wss%3A%2F%2Fr.invalid&secret=x', session: new Promise<never>(() => {}), cancel: vi.fn() }; pairings.push(p); return p; },
}));

vi.stubGlobal('fetch', (path: string) => {
  const url = new URL(path, 'http://app');
  if (url.pathname === '/api/config') return Promise.resolve(new Response(JSON.stringify({ discovery: 'itunes', sources: { apple: true, lightning: true }, nostrRelays: ['wss://relay.example'], dictation: false, version: 't' })));
  return Promise.resolve(new Response('{}', { status: 404 }));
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
const { NOSTR_KEY, NostrCancelled } = await import('../src/lib/nostr/index.ts');
const App = (await import('../src/ui/App.svelte')).default;
let component: Record<string, unknown>;

const settle = async (ms = 80) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.key ?? document.activeElement?.tagName;
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const account = () => byKey('account')!;
/** What the account button says (its name, or Sign in), without the picture's initial. */
const says = () => (account().querySelector('.name')?.textContent ?? account().textContent!).trim();
/** A layout for the open menu: its items one under another (jsdom has none of its own). */
function layOut() {
  document.querySelectorAll<HTMLElement>('[role="dialog"] [data-focusable]').forEach((el, i) => {
    el.getBoundingClientRect = () => ({ left: 1400, right: 1800, top: 200 + i * 60, bottom: 250 + i * 60, width: 400, height: 50, x: 1400, y: 200 + i * 60, toJSON() {} }) as DOMRect;
  });
}
function keydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
}
const press = async (key: string) => { keydown(key); await settle(); };
async function ok() { if (!keydown('Enter').defaultPrevented) (document.activeElement as HTMLElement).click(); await settle(); }
/** The remote's Back: Alt+Left, which the browser does (nothing may cancel it). */
async function back() {
  expect(keydown('ArrowLeft', { altKey: true }).defaultPrevented).toBe(false);
  history.back();
  await settle();
}

/** Who signs in, their profile on the relays, and what the reader was asked. */
const sk = generateSecretKey(), ME = getPublicKey(sk);
let relayProfile: Record<string, unknown> | null = { display_name: 'Ben W', name: 'ben', picture: 'https://pics.example/ben.jpg' };
let answering = true;
/** Set: the next lookup waits for it to be resolved. */
let hold: Promise<void> | null = null;
const asked: string[][] = [];
const askedRelays: string[][] = [];
const reader: RelayReader = {
  query: async (relays, filters) => {
    asked.push(filters[0]!.authors!);
    askedRelays.push(relays);
    if (hold) await hold;
    if (!answering) throw new Error('No relay answered');
    const who = filters[0]!.authors![0]!;
    return { events: relayProfile && who === ME ? [finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000) - 10, tags: [], content: JSON.stringify(relayProfile) }, sk)] : [], complete: true };
  },
};
const session = (userPubkey = ME): SavedSession => ({ clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://signer.example'], secret: null }, userPubkey });
const signer = (): Signer & { close: ReturnType<typeof vi.fn> } => ({ getPublicKey: async () => ME, signEvent: vi.fn(), close: vi.fn(async () => {}) }) as never;
async function signIn(user = ME) { app.nostr.adopt(signer(), session(user)); app.nostrChanged(); await settle(); }

beforeAll(async () => {
  app.accountReader = reader;
  component = mount(App, { target: document.body });
  await settle(300);
});
afterAll(() => unmount(component));
beforeEach(async () => {
  while (app.router.dialogs.length) { history.back(); await settle(); }
  if (app.router.current.screen.name !== 'home' || app.router.stack.length > 1) { app.router.openTab({ name: 'home' }); await settle(); }
  if (app.nostrPaired) { app.unpairNostr(); await settle(); }
  app.toasts = [];
});

describe('the header', () => {
  it('has no clock', () => {
    const header = document.querySelector('header')!;
    expect(header.querySelector('.clock')).toBeNull();
    expect(header.textContent).not.toMatch(/\d{1,2}[:.]\d{2}/);
  });

  it('signed out, says Sign in at the top right, which opens pairing; Back closes it, back on the button', async () => {
    const header = document.querySelector('header')!;
    expect(header.lastElementChild!.contains(account())).toBe(true); // the last thing in it: top right
    expect(says()).toBe('Sign in');
    account().focus();
    await ok();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['pair']);
    expect(document.querySelector('[role="dialog"] svg, [role="dialog"] canvas, [role="dialog"] img')).not.toBeNull(); // the QR
    await back();
    expect(app.router.dialogs).toHaveLength(0);
    expect(pairings.at(-1)!.cancel).toHaveBeenCalled();
    expect(focused()).toBe('account');
  });

  it('signed in, shows their picture and display name, asked once, of the configured relays only', async () => {
    asked.length = askedRelays.length = 0;
    await signIn();
    expect(says()).toBe('Ben W');
    expect(account().querySelector('img')!.getAttribute('src')).toBe('https://pics.example/ben.jpg');
    expect(asked).toEqual([[ME]]);
    expect(askedRelays).toEqual([['wss://relay.example']]);
    // The same pairing written again by another window: not asked again.
    const same = localStorage.getItem(NOSTR_KEY)!;
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: same }));
    await settle();
    expect(asked).toEqual([[ME]]);
  });

  it('signing out forgets the profile (kept and this session’s), so signing in again asks again', async () => {
    asked.length = 0;
    await signIn();
    expect(JSON.parse(localStorage.getItem('sofa-podcasts:accounts')!)[ME].name).toBe('Ben W');
    app.unpairNostr(); await settle();
    expect(says()).toBe('Sign in');
    expect(JSON.parse(localStorage.getItem('sofa-podcasts:accounts') ?? '{}')[ME]).toBeUndefined();
    await signIn();
    expect(says()).toBe('Ben W');
    expect(asked).toEqual([[ME], [ME]]);
  });

  it('a lookup still running when they sign out comes to nothing', async () => {
    app.unpairNostr(); // (forgets what the last test kept)
    let answer = () => {};
    hold = new Promise((r) => { answer = r; });
    await signIn();
    expect(says()).toMatch(/^npub1/);
    app.unpairNostr(); await settle();
    hold = null;
    answer();
    await settle();
    expect(JSON.parse(localStorage.getItem('sofa-podcasts:accounts') ?? '{}')[ME]).toBeUndefined();
    expect(app.account).toBeNull();
    expect(says()).toBe('Sign in');
  });

  it('with no profile, goes by a short npub and its initial', async () => {
    const other = getPublicKey(generateSecretKey());
    await signIn(other);
    expect(says()).toMatch(/^npub1[0-9a-z]{5}…[0-9a-z]{6}$/);
    expect(account().querySelector('.avatar')!.textContent).toBe('n'); // its initial (shown in capitals)
    expect(account().querySelector('img')).toBeNull();
  });

  it('a picture that won’t load shows the initial instead', async () => {
    await signIn();
    account().querySelector('img')!.dispatchEvent(new Event('error'));
    await settle();
    expect(account().querySelector('img')).toBeNull();
    expect(account().querySelector('.avatar')!.textContent).toBe('B');
  });

  it('keeps the name it showed when no relay answers', async () => {
    const someone = generateSecretKey(), them = getPublicKey(someone);
    localStorage.setItem('sofa-podcasts:accounts', JSON.stringify({ ...JSON.parse(localStorage.getItem('sofa-podcasts:accounts') ?? '{}'), [them]: { name: 'Kept', picture: '', at: 1, seen: Date.now() } }));
    answering = false;
    await signIn(them);
    await settle(200);
    expect(says()).toBe('Kept');
    answering = true;
  });
});

describe('the account menu', () => {
  it('opens from the button, is moved through with Up and Down, and Back closes it, back on the button', async () => {
    await signIn();
    account().focus();
    await ok();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['account']);
    const menu = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Your account"]')!;
    expect(menu.textContent).toContain('Ben W');
    expect(menu.textContent).toMatch(/npub1[0-9a-z]{5}…/);
    expect(menu.querySelector('img')!.getAttribute('src')).toBe('https://pics.example/ben.jpg');
    // Who it is: shown, not something to land on.
    expect([...menu.querySelectorAll('[data-focusable]')].map((e) => (e as HTMLElement).dataset.key)).toEqual(['account-settings', 'account-sign-out']);
    expect(focused()).toBe('account-settings');
    layOut();
    await press('ArrowDown');
    expect(focused()).toBe('account-sign-out');
    await press('ArrowUp');
    expect(focused()).toBe('account-settings');
    await press('ArrowDown'); await press('ArrowDown'); // nothing below: stays in the menu
    expect(focused()).toBe('account-sign-out');
    await back();
    expect(app.router.dialogs).toHaveLength(0);
    expect(focused()).toBe('account');
    // Escape (a keyboard's Back) does the same.
    await ok();
    await press('Escape');
    expect(app.router.dialogs).toHaveLength(0);
    expect(focused()).toBe('account');
  });

  it('Nostr settings goes to Settings, on its Nostr part', async () => {
    await signIn();
    account().focus();
    await ok();
    await ok(); // Nostr settings
    await settle(200);
    expect(app.router.current.screen.name).toBe('settings');
    expect(app.router.dialogs).toHaveLength(0);
    expect(focused()).toBe('n-unpair');
  });

  it('Sign out asks first: Cancel keeps you signed in; Sign out forgets the pairing, as Unpair does', async () => {
    await signIn();
    account().focus();
    await ok();
    layOut();
    await press('ArrowDown');
    await ok(); // Sign out
    await settle();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['confirm']);
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Sign out?');
    expect(document.activeElement!.textContent).toBe('Cancel'); // OK alone never signs out
    await ok();
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.nostrPaired).toBe(true);
    expect(focused()).toBe('account');
    await ok();
    layOut();
    await press('ArrowDown');
    await ok();
    await settle();
    const [cancel, confirm] = document.querySelectorAll<HTMLElement>('[role="dialog"] [data-focusable]');
    cancel!.getBoundingClientRect = () => ({ left: 700, right: 900, top: 500, bottom: 560, width: 200, height: 60 }) as DOMRect;
    confirm!.getBoundingClientRect = () => ({ left: 950, right: 1150, top: 500, bottom: 560, width: 200, height: 60 }) as DOMRect;
    await press('ArrowRight');
    expect(document.activeElement!.textContent).toBe('Sign out');
    await ok();
    await settle();
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.nostrPaired).toBe(false);
    expect(app.nostr.session).toBeNull();
    expect(JSON.parse(localStorage.getItem(NOSTR_KEY)!).session).toBeNull();
    expect(says()).toBe('Sign in');
    expect(focused()).toBe('account');
    expect(app.toasts.map((t) => t.text)).toContain('Signed out');
  });
});

describe('another window', () => {
  it('pairing or unpairing there shows here at once', async () => {
    const saved = JSON.stringify({ session: session(), settings: { approvedAt: null, shareStatus: false } });
    localStorage.setItem(NOSTR_KEY, saved);
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: saved }));
    await settle();
    expect(app.nostrPaired).toBe(true);
    expect(says()).toBe('Ben W');
    const gone = JSON.stringify({ session: null, settings: { approvedAt: null, shareStatus: false } });
    localStorage.setItem(NOSTR_KEY, gone);
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: gone }));
    await settle();
    expect(app.nostrPaired).toBe(false);
    expect(says()).toBe('Sign in');
  });
});

describe('a dialog for the signed-in account, when the account changes', () => {
  const OTHER = getPublicKey(generateSecretKey());
  /** Another window pairs someone else (or, with null, signs out). */
  async function elsewhere(user: string | null) {
    const value = JSON.stringify({ session: user ? { ...session(user), clientSecret: 'd'.repeat(64) } : null, settings: { approvedAt: null, shareStatus: false } });
    localStorage.setItem(NOSTR_KEY, value);
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: value }));
    await settle();
  }
  async function openSignOut() {
    account().focus();
    await ok();
    layOut();
    await press('ArrowDown');
    await ok();
    await settle();
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Sign out?');
  }

  it('Sign out, open for one account, goes when another signs in elsewhere, and signs nobody out', async () => {
    await signIn();
    await openSignOut();
    await elsewhere(OTHER);
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
    expect(app.nostr.session?.userPubkey).toBe(OTHER);
  });

  it('Sign out confirmed in the moment the account changed: signs nobody out', async () => {
    await signIn();
    await openSignOut();
    // Paired as someone else, and Sign out pressed before anything else has happened.
    app.nostr.adopt(signer(), { ...session(OTHER), clientSecret: 'e'.repeat(64) });
    app.nostrChanged();
    [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent === 'Sign out')!.click();
    await settle();
    expect(app.nostr.session?.userPubkey).toBe(OTHER);
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
    expect(app.router.dialogs).toHaveLength(0);
  });

  it('the account menu goes when they are signed out in another window', async () => {
    await signIn();
    account().focus();
    await ok();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['account']);
    await elsewhere(null);
    expect(app.router.dialogs).toHaveLength(0);
    expect(says()).toBe('Sign in');
    expect(focused()).toBe('account');
  });

  it('Allow posting, open for one account, never allows another', async () => {
    await signIn();
    app.router.openTab({ name: 'settings' });
    await settle();
    byKey('n-approve')!.click();
    await settle();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['confirm']);
    await elsewhere(OTHER);
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.nostr.approved).toBe(false);
  });

  it('Share, open for one account, goes when another signs in, and posts nothing', async () => {
    await signIn();
    const publish = vi.spyOn(app.nostr, 'publish');
    const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
    app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
    await settle();
    await elsewhere(OTHER);
    expect(app.router.dialogs).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
    publish.mockRestore();
  });

  describe('another window saved another pairing, and its storage event hasn’t come yet', () => {
    /** Written as the other window does, with no event here. */
    const quietly = (user: string, approvedAt: number | null = null) => localStorage.setItem(NOSTR_KEY, JSON.stringify({ session: { ...session(user), clientSecret: 'f'.repeat(64) }, settings: { approvedAt, shareStatus: false } }));
    const saved = () => JSON.parse(localStorage.getItem(NOSTR_KEY)!) as { session: { userPubkey: string } | null; settings: { approvedAt: number | null } };
    const press = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent === label)!.click();

    it('Sign out signs nobody out, and leaves their pairing as it was saved', async () => {
      await signIn();
      await openSignOut();
      quietly(OTHER);
      press('Sign out');
      await settle();
      expect(saved().session?.userPubkey).toBe(OTHER);
      expect(app.nostr.session?.userPubkey).toBe(OTHER);
      expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
    });

    it('Allow posting allows nobody', async () => {
      await signIn();
      app.router.openTab({ name: 'settings' });
      await settle();
      byKey('n-approve')!.click();
      await settle();
      quietly(OTHER);
      press('Allow posting');
      await settle();
      expect(saved().settings.approvedAt).toBeNull();
      expect(saved().session?.userPubkey).toBe(OTHER);
    });

    it('a stale confirmation is closed once: one toast, one Back', async () => {
      await signIn();
      app.router.openTab({ name: 'settings' });
      await settle();
      byKey('n-approve')!.click();
      await settle();
      quietly(OTHER);
      const backs = vi.spyOn(history, 'back'), goes = vi.spyOn(history, 'go');
      press('Allow posting');
      await settle();
      expect(app.toasts.filter((t) => t.text === 'Signed-in account changed')).toHaveLength(1);
      expect(backs.mock.calls.length + goes.mock.calls.length).toBe(1);
      expect(app.router.dialogs).toHaveLength(0);
      backs.mockRestore(); goes.mockRestore();
    });

    it('Share already waiting for the signer: the account changes meanwhile, nothing is posted, said once', async () => {
      await signIn();
      app.nostr.approve(); app.nostrChanged();
      let signed!: () => void;
      let postedAnyway = false;
      const publish = vi.spyOn(app.nostr, 'publish').mockImplementation(async (_t, o) => {
        await new Promise<void>((r) => { signed = r; });
        if (o?.stillFor && !o.stillFor()) throw new NostrCancelled('Not posted: the signed-in account changed');
        postedAnyway = true;
        return { event: {} as never, result: { ok: ['a'], failed: [] } };
      });
      const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
      app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
      await settle();
      press('Post');
      await settle();
      quietly(OTHER, 1); // saved by the other window while the phone was asked
      signed();
      await settle();
      expect(postedAnyway).toBe(false);
      expect(saved().session?.userPubkey).toBe(OTHER);
      expect(app.router.dialogs).toHaveLength(0);
      expect(app.toasts.map((t) => t.text)).toEqual(['Signed-in account changed']);
      publish.mockRestore();
    });

    it('Sign out, confirmed: one toast (Signed out), one Back', async () => {
      await signIn();
      await openSignOut();
      const backs = vi.spyOn(history, 'back'), goes = vi.spyOn(history, 'go');
      press('Sign out');
      await settle();
      expect(app.nostrPaired).toBe(false);
      expect(app.toasts.map((t) => t.text)).toEqual(['Signed out']);
      expect(backs.mock.calls.length + goes.mock.calls.length).toBe(1);
      expect(app.router.dialogs).toHaveLength(0);
      backs.mockRestore(); goes.mockRestore();
    });

    it('Share waiting for the signer, and the other window’s storage event comes: one toast', async () => {
      await signIn();
      app.nostr.approve(); app.nostrChanged();
      let signed!: () => void;
      const publish = vi.spyOn(app.nostr, 'publish').mockImplementation(async (_t, o) => {
        await new Promise<void>((resolve, reject) => { signed = resolve; o?.signal?.addEventListener('abort', () => reject(new NostrCancelled('Not posted')), { once: true }); });
        return { event: {} as never, result: { ok: ['a'], failed: [] } };
      });
      const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
      app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
      await settle();
      press('Post');
      await settle();
      quietly(OTHER, 1);
      dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: localStorage.getItem(NOSTR_KEY) }));
      await settle();
      signed?.();
      await settle();
      expect(app.router.dialogs).toHaveLength(0);
      expect(app.toasts.map((t) => t.text)).toEqual(['Signed-in account changed']);
      publish.mockRestore();
    });

    for (const [ending, said] of [['posted', 'Posted to 1 relay.'], ['failed', 'No relay accepted the post']] as const) {
      it(`Share already handed to the relays when the account changes: how it ended is said (${ending})`, async () => {
        await signIn();
        app.nostr.approve(); app.nostrChanged();
        let answer!: () => void;
        const publish = vi.spyOn(app.nostr, 'publish').mockImplementation(async (_t, o) => {
          o?.onSending?.(); // signed, and on its way: can't be called back
          await new Promise<void>((r) => { answer = r; });
          if (ending === 'failed') throw new Error('No relay accepted the post');
          return { event: {} as never, result: { ok: ['a'], failed: [] } };
        });
        const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
        app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
        await settle();
        press('Post');
        await settle();
        quietly(OTHER, 1);
        dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: localStorage.getItem(NOSTR_KEY) }));
        await settle();
        expect(app.router.dialogs).toHaveLength(0);
        answer();
        await settle();
        expect(app.toasts.map((t) => t.text)).toEqual(['Signed-in account changed', said]);
        publish.mockRestore();
      });
    }

    it('Share left with Back while the signer is asked: says Not posted', async () => {
      await signIn();
      app.nostr.approve(); app.nostrChanged();
      const publish = vi.spyOn(app.nostr, 'publish').mockImplementation((_t, o) => new Promise((_r, reject) => o?.signal?.addEventListener('abort', () => reject(new NostrCancelled('Not posted')), { once: true })));
      const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
      app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
      await settle();
      press('Post');
      await settle();
      await back();
      await settle();
      expect(app.toasts.map((t) => t.text)).toEqual(['Not posted']);
      publish.mockRestore();
    });

    it('Share posts nothing', async () => {
      await signIn();
      app.nostr.approve(); app.nostrChanged();
      const publish = vi.spyOn(app.nostr, 'publish');
      const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
      app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
      await settle();
      quietly(OTHER, 1);
      press('Post');
      await settle();
      expect(publish).not.toHaveBeenCalled();
      expect(saved().session?.userPubkey).toBe(OTHER);
      publish.mockRestore();
    });
  });
});
