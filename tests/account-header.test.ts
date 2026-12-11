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
// `answer`: the phone answers it (a test says who with).
const pairings: { cancel: ReturnType<typeof vi.fn>; answer: (done: { signer: Signer; saved: SavedSession }) => void }[] = [];
vi.mock('../src/lib/nostr/signer.ts', async (original) => ({
  ...(await original<object>()),
  startPairing: () => {
    let answer!: (done: { signer: Signer; saved: SavedSession }) => void;
    const p = { uri: 'nostrconnect://' + 'a'.repeat(64) + '?relay=wss%3A%2F%2Fr.invalid&secret=x', session: new Promise<{ signer: Signer; saved: SavedSession }>((r) => { answer = r; }), cancel: vi.fn(), answer };
    pairings.push(p);
    return p;
  },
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
const { shortNpub } = await import('../src/lib/nostr/account.ts');
const App = (await import('../src/ui/App.svelte')).default;
let component: Record<string, unknown>;

const settle = async (ms = 80) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.key ?? document.activeElement?.tagName;
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const account = () => byKey('account')!;
/** What the account button says (its name, or Sign in), without the picture's initial. */
const says = () => (account().querySelector('.name')?.textContent ?? account().textContent!).trim();
/**
 * The open menu laid out as the TV draws it (jsdom has no layout of its own): each account a row,
 * its own button filling the left, Pair again and Sign out at the row's right end (smaller, and
 * centred on it); Add account and Nostr settings, full width, one under another below the rows.
 */
function layOut() {
  const box = (el: HTMLElement, left: number, top: number, width: number, height: number) => {
    el.getBoundingClientRect = () => ({ left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
  };
  const LEFT = 1000, RIGHT = 2000;
  let top = 200;
  document.querySelectorAll<HTMLElement>('[role="dialog"] .account').forEach((row) => {
    const [use, ...side] = [...row.querySelectorAll<HTMLElement>('[data-focusable]')];
    let left = RIGHT;
    for (const el of side.reverse()) { left -= 160; box(el, left, top + 15, 150, 50); }
    box(use!, LEFT, top, left - 10 - LEFT, 80);
    top += 90;
  });
  document.querySelectorAll<HTMLElement>('[role="dialog"] .items [data-focusable]').forEach((el) => { box(el, LEFT, top, RIGHT - LEFT, 60); top += 70; });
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
  while (app.nostrPaired) { app.unpairNostr(); await settle(); }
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
    // The account (signed in, marked so), its Sign out, then Add account and Nostr settings.
    expect([...menu.querySelectorAll('[data-focusable]')].map((e) => (e as HTMLElement).dataset.key)).toEqual([`account-use-${ME}`, `account-sign-out-${ME}`, 'account-add', 'account-settings']);
    expect(byKey(`account-use-${ME}`)!.querySelector('[data-tag="signed-in"]')!.textContent).toBe('✓ Signed in');
    expect(byKey(`account-use-${ME}`)!.getAttribute('aria-checked')).toBe('true');
    expect(byKey(`account-sign-out-${ME}`)!.getAttribute('aria-label')).toBe('Sign out of Ben W');
    expect(focused()).toBe(`account-use-${ME}`);
    layOut();
    await press('ArrowRight'); // along the row: its Sign out
    expect(focused()).toBe(`account-sign-out-${ME}`);
    await press('ArrowLeft');
    expect(focused()).toBe(`account-use-${ME}`);
    await press('ArrowDown'); // below the rows: Add account
    expect(focused()).toBe('account-add');
    await press('ArrowUp');
    expect(focused()).toBe(`account-use-${ME}`);
    for (let i = 0; i < 5; i++) await press('ArrowDown'); // nothing below: stays in the menu
    expect(focused()).toBe('account-settings');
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
    byKey('account-settings')!.focus();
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
    await press('ArrowRight');
    await ok(); // Sign out
    await settle();
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['confirm']);
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Sign out of Ben W?');
    expect(document.activeElement!.textContent).toBe('Cancel'); // OK alone never signs out
    await ok();
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.nostrPaired).toBe(true);
    expect(focused()).toBe('account');
    await ok();
    layOut();
    await press('ArrowRight');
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
    await press('ArrowRight');
    await ok();
    await settle();
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toMatch(/^Sign out of .+\?$/);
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

describe('several accounts', () => {
  const TIMEOUT = 'nostr-tools/nip46: timeout after 45000ms waiting for "sign_event"';
  const keyOf = () => getPublicKey(generateSecretKey());
  /** A pairing for `user`, its own client key each time (as each pairing has). */
  let n = 0;
  const pairingFor = (user: string): SavedSession => ({ ...session(user), clientSecret: (++n).toString(16).padStart(2, '0').repeat(32) });
  const signerFor = (user: string, sign: Signer['signEvent'] = vi.fn()): Signer & { close: ReturnType<typeof vi.fn> } => ({ getPublicKey: async () => user, signEvent: sign, close: vi.fn(async () => {}) }) as never;
  const keys = () => app.nostrAccounts.map((a) => [a.pubkey, a.active]);
  async function openMenu() { account().focus(); await ok(); expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['account']); }
  const click = async (key: string) => { byKey(key)!.click(); await settle(); };
  const pressIn = async (label: string) => { [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent === label)!.click(); await settle(); };

  it('migration: one account saved by an earlier version shows as the one account, signed in', async () => {
    const saved = JSON.stringify({ session: session(), settings: { approvedAt: 5, shareStatus: false } });
    localStorage.setItem(NOSTR_KEY, saved);
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: saved }));
    await settle();
    expect(keys()).toEqual([[ME, true]]);
    expect(app.nostrApproved).toBe(true);
    expect(localStorage.getItem(NOSTR_KEY)).toBe(saved); // nothing rewritten
  });

  it('Add account pairs another phone and signs in as it; OK on the first switches back at once; Sign out of one forgets only it', async () => {
    await signIn();
    const first = app.nostr.session;
    await openMenu();
    await click('account-add');
    expect(app.router.dialogs.map((d) => d.dialog)).toEqual([expect.objectContaining({ kind: 'pair', add: true })]);
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Add an account');
    const OTHER = keyOf();
    pairings.at(-1)!.answer({ signer: signerFor(OTHER), saved: pairingFor(OTHER) });
    await settle();
    expect(app.router.dialogs).toHaveLength(0);
    expect(keys()).toEqual([[OTHER, true], [ME, false]]);
    expect(app.toasts.map((t) => t.text)).toEqual([`Signed in as ${shortNpub(OTHER)}`]);
    // Both in the menu, with their names and pictures; the signed-in one marked.
    await openMenu();
    expect(byKey(`account-use-${OTHER}`)!.querySelector('[data-tag="signed-in"]')).not.toBeNull();
    expect(byKey(`account-use-${ME}`)!.querySelector('[data-tag="signed-in"]')).toBeNull();
    expect(byKey(`account-use-${ME}`)!.textContent).toContain('Ben W');
    expect(byKey(`account-use-${ME}`)!.querySelector('img')!.getAttribute('src')).toBe('https://pics.example/ben.jpg');
    app.toasts = [];
    const backs = vi.spyOn(history, 'back'), goes = vi.spyOn(history, 'go');
    await click(`account-use-${ME}`); // no phone asked
    expect(app.nostr.session).toEqual(first); // its own pairing, as it was
    expect(keys()).toEqual([[ME, true], [OTHER, false]]);
    expect(says()).toBe('Ben W');
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.toasts.map((t) => t.text)).toEqual(['Signed in as Ben W']); // not "Signed-in account changed" too
    expect(backs.mock.calls.length + goes.mock.calls.length).toBe(1);
    backs.mockRestore(); goes.mockRestore();
    // Sign out of the other one: asked first, then only it goes.
    await openMenu();
    await click(`account-sign-out-${OTHER}`);
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toMatch(/^Sign out of npub1.+\?$/);
    await pressIn('Sign out');
    expect(keys()).toEqual([[ME, true]]);
    expect(JSON.parse(localStorage.getItem(NOSTR_KEY)!).accounts).toBeUndefined();
  });

  it('with the remote: Left and Right along a row reach Pair again and Sign out; Up and Down go between rows', async () => {
    const OTHER = keyOf();
    await signIn();
    app.adoptPairing(signerFor(OTHER), pairingFor(OTHER)); // OTHER signed in, ME below
    // ME's phone stopped answering (marked as saved): its row has Pair again too.
    const saved = JSON.parse(localStorage.getItem(NOSTR_KEY)!) as { accounts: { settings: Record<string, unknown> }[] };
    saved.accounts[0]!.settings.notAnswering = true;
    localStorage.setItem(NOSTR_KEY, JSON.stringify(saved));
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: localStorage.getItem(NOSTR_KEY) }));
    await settle();
    await openMenu();
    layOut();
    expect(focused()).toBe(`account-use-${OTHER}`); // on the signed-in one
    await press('ArrowRight');
    expect(focused()).toBe(`account-sign-out-${OTHER}`);
    await press('ArrowDown'); // the row below, at its right end
    expect(focused()).toBe(`account-sign-out-${ME}`);
    await press('ArrowLeft');
    expect(focused()).toBe(`account-pair-again-${ME}`);
    await press('ArrowLeft');
    expect(focused()).toBe(`account-use-${ME}`);
    await press('ArrowUp');
    expect(focused()).toBe(`account-use-${OTHER}`);
    await press('ArrowDown');
    await press('ArrowRight');
    expect(focused()).toBe(`account-pair-again-${ME}`);
    expect(byKey(`account-pair-again-${ME}`)!.getAttribute('aria-label')).toBe('Pair Ben W again');
    await ok(); // Pair again, for ME
    expect(app.router.dialogs.map((d) => d.dialog)).toEqual([expect.objectContaining({ kind: 'pair', again: ME })]);
  });

  it('Add account answered by a phone already paired here: signed in as it, and said so by name', async () => {
    const OTHER = keyOf();
    await signIn();
    app.adoptPairing(signerFor(OTHER), pairingFor(OTHER));
    await settle();
    await openMenu();
    await click('account-add');
    pairings.at(-1)!.answer({ signer: signerFor(ME), saved: pairingFor(ME) });
    await settle();
    expect(keys()).toEqual([[ME, true], [OTHER, false]]);
    expect(app.toasts.map((t) => t.text)).toEqual(['Already paired: signed in as Ben W']);
  });

  it('Settings → Nostr: Sign out, asked as the menu asks (which account goes, and which is signed in instead)', async () => {
    const OTHER = keyOf();
    app.adoptPairing(signerFor(OTHER), pairingFor(OTHER));
    await signIn(); // ME signed in, OTHER kept
    app.router.openTab({ name: 'settings' });
    await settle();
    expect(byKey('n-unpair')!.textContent).toBe('Sign out');
    expect(byKey('n-unpair')!.classList.contains('danger')).toBe(false); // red only while focused
    await click('n-unpair');
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Sign out of Ben W?');
    expect(document.querySelector('[role="dialog"] p')!.textContent).toContain(`switches to ${shortNpub(OTHER)}`);
    app.toasts = [];
    await pressIn('Sign out');
    expect(keys()).toEqual([[OTHER, true]]);
    expect(app.toasts.map((t) => t.text)).toEqual(['Signed out of Ben W']);
    // The last one: no one to switch to, and just "Signed out".
    await click('n-unpair');
    expect(document.querySelector('[role="dialog"] p')!.textContent).not.toContain('switches to');
    await pressIn('Sign out');
    expect(app.nostrPaired).toBe(false);
    expect(app.toasts.at(-1)!.text).toBe('Signed out');
  });

  it('OK on an account another window has just signed out of (not heard yet): nothing changes, and it says so', async () => {
    const OTHER = keyOf();
    await signIn();
    app.adoptPairing(signerFor(OTHER), pairingFor(OTHER));
    app.switchAccount(ME);
    await settle();
    await openMenu();
    // Another window signs out of OTHER: only storage knows yet.
    const there = new (await import('../src/lib/nostr/client.ts')).NostrClient((await import('../src/lib/nostr/client.ts')).localNostrStorage(localStorage), { publish: async () => ({ ok: [], failed: [] }) }, () => []);
    there.forget(OTHER);
    app.toasts = [];
    await click(`account-use-${OTHER}`);
    expect(keys()).toEqual([[ME, true]]);
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.toasts.map((t) => [t.text, t.tone])).toEqual([[`${shortNpub(OTHER)} isn’t paired on this TV any more`, 'error']]);
  });

  it('signing out of the one signed in switches to the most recently used other; of the last, signs out', async () => {
    const [B, C] = [keyOf(), keyOf()];
    await signIn();
    app.adoptPairing(signerFor(B), pairingFor(B));
    app.adoptPairing(signerFor(C), pairingFor(C));
    app.switchAccount(B); // C used last, then ME
    expect(keys()).toEqual([[B, true], [C, false], [ME, false]]);
    await openMenu();
    await click(`account-sign-out-${B}`);
    expect(document.querySelector('[role="dialog"] p')!.textContent).toContain('switches to');
    await pressIn('Sign out');
    expect(keys()).toEqual([[C, true], [ME, false]]);
    expect(app.toasts.at(-1)!.text).toMatch(/^Signed out of npub1/);
    app.signOutOf(C); app.signOutOf(ME);
    await settle();
    expect(app.nostrPaired).toBe(false);
    expect(says()).toBe('Sign in');
  });

  it('four at most: Add account says so and offers to sign out of one (never evicts one); a fifth key answering Pair again is refused, its signer closed', async () => {
    await signIn();
    const more = [keyOf(), keyOf(), keyOf()];
    for (const k of more) app.adoptPairing(signerFor(k), pairingFor(k));
    await settle();
    expect(app.nostrAccounts).toHaveLength(4);
    await openMenu();
    await click('account-add');
    expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['account']); // no pairing started
    expect(byKey('account-full')!.textContent).toBe('Up to 4 accounts. Sign out of one to add another.');
    expect(focused()).toBe(`account-sign-out-${app.nostrAccounts.at(-1)!.pubkey}`);
    await back();
    // Pair again for one, and a fifth account answers: refused, nothing changes.
    const before = keys();
    app.router.openDialog({ kind: 'pair', pairing: app.pairing, again: ME });
    await settle();
    const fifth = signerFor(keyOf());
    pairings.at(-1)!.answer({ signer: fifth, saved: pairingFor(await fifth.getPublicKey()) });
    await settle();
    expect(keys()).toEqual(before);
    expect(fifth.close).toHaveBeenCalled();
    expect(app.toasts.map((t) => t.text)).toContain('Sofa Podcasts keeps up to 4 accounts. Sign out of one to add another.');
    expect(() => app.adoptPairing(signerFor(keyOf()), pairingFor(keyOf()))).toThrow(/up to 4/);
  });

  it('a switch, here or in another window: dialogs acting for the old account close, Home’s friends row and the key guard follow', async () => {
    const { nostrHome } = await import('../src/ui/nostr-home.ts');
    const { ownKeyGuard } = await import('../src/ui/key-guard.ts');
    const OTHER = keyOf();
    await signIn();
    app.adoptPairing(signerFor(OTHER), pairingFor(OTHER));
    app.switchAccount(ME);
    await settle();
    // ME's friends row, as Home had it.
    const card = { key: 'guid:x', from: 'index', feedUrl: 'https://f.example/feed', showGuid: 'aaaaaaaa-1111-5111-8111-111111111111', showTitle: 'S', image: '', itemGuid: 'x', title: 'X', count: 1, latest: 1, people: [] } as never;
    nostrHome.friends = [card]; nostrHome.friendsOf = ME;
    const publish = vi.spyOn(app.nostr, 'publish');
    const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
    app.router.openDialog({ kind: 'share', episode, pairing: app.pairing });
    await settle();
    // Another window switches to OTHER: it saves the whole record, this one follows its storage event.
    const other = new (await import('../src/lib/nostr/client.ts')).NostrClient((await import('../src/lib/nostr/client.ts')).localNostrStorage(localStorage), { publish: async () => ({ ok: [], failed: [] }) }, () => []);
    await other.switchTo(OTHER);
    dispatchEvent(new StorageEvent('storage', { key: NOSTR_KEY, newValue: localStorage.getItem(NOSTR_KEY) }));
    await settle();
    expect(keys()).toEqual([[OTHER, true], [ME, false]]);
    expect(app.router.dialogs).toHaveLength(0);
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
    expect(publish).not.toHaveBeenCalled();
    publish.mockRestore();
    expect(nostrHome.shownFriends).toEqual([]); // ME's row is not OTHER's
    // Neither account's key goes to a relay that isn't configured.
    const filters = [{ kinds: [1], authors: [ME, OTHER, 'c'.repeat(64)] }];
    expect(ownKeyGuard('wss://elsewhere.example', filters)).toEqual([{ kinds: [1], authors: ['c'.repeat(64)] }]);
  });

  it('the phone stops answering: the error says so, the account is marked in the menu (and Settings); Pair again with the same key keeps it, with another adds it', async () => {
    const sign = vi.fn(async () => { throw new Error(TIMEOUT); });
    app.nostr.adopt(signerFor(ME, sign), pairingFor(ME)); app.nostrChanged();
    app.nostr.approve(); app.nostrChanged();
    await settle();
    await expect(app.nostr.publish({ kind: 1, created_at: 1, tags: [], content: 'hi' })).rejects.toThrow('Your phone didn’t answer. If you removed Sofa from your signer, pair again.');
    await settle();
    expect(app.nostrAccounts).toEqual([expect.objectContaining({ pubkey: ME, notAnswering: true })]);
    await openMenu();
    expect(byKey(`account-use-${ME}`)!.querySelector('[data-tag="not-answering"]')!.textContent).toBe('Phone not answering');
    await click(`account-pair-again-${ME}`);
    expect(app.router.dialogs.map((d) => d.dialog)).toEqual([expect.objectContaining({ kind: 'pair', again: ME })]);
    expect(document.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Pair Ben W again');
    const fresh = pairingFor(ME);
    pairings.at(-1)!.answer({ signer: signerFor(ME), saved: fresh });
    await settle();
    expect(app.nostr.session).toEqual(fresh);
    expect(keys()).toEqual([[ME, true]]);
    expect(app.nostrAccounts[0]!.notAnswering).toBe(false);
    expect(app.nostrApproved).toBe(true); // its account data kept
    expect(app.toasts.map((t) => t.text)).toContain('Paired again');
    // Marked again; Settings says so and offers Pair again too. Another key answers: added, as Add account.
    const again = app.nostr.session!;
    app.nostr.adopt(signerFor(ME, sign), again);
    await expect(app.nostr.sign({ kind: 1, created_at: 1, tags: [], content: 'hi' })).rejects.toThrow(/pair again/);
    await settle();
    app.router.openTab({ name: 'settings' });
    await settle();
    expect(byKey('n-not-answering')!.textContent).toContain('Phone not answering');
    await click('n-pair-again');
    const OTHER = keyOf();
    pairings.at(-1)!.answer({ signer: signerFor(OTHER), saved: pairingFor(OTHER) });
    await settle();
    expect(keys()).toEqual([[OTHER, true], [ME, false]]);
    expect(app.nostrAccounts[1]!.notAnswering).toBe(true); // still ME's to put right
  });
});
