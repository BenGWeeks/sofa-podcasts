// The boost dialog with ZAPS on: "Zap" only when it really is one, the first-zap notice, the
// phone's signer asked only when paired with posting approved, and a silent fall back to a plain
// QR boost ("Boost to") whenever anything is missing or fails. No relay, signer or wallet is real.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import type { Episode } from '../src/lib/types.ts';
import type { ValueBlock } from '../src/lib/value.ts';
import { EPISODE_ID, feedXml } from './value-feed.ts';
import type { Dialog } from '../src/lib/nav/router.svelte.ts';

const flags = vi.hoisted(() => ({ ZAPS: true }));
vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: true, WALLET: false, AUTO_STATUS: false, get ZAPS() { return flags.ZAPS; } }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});

const listener = generateSecretKey();
const RECIPIENT = getPublicKey(generateSecretKey());
const ADDRESS = 'alice@pay.example.com';

const asked: string[] = [];
/** The bodies of the invoice requests. */
const invoiceAsks: Record<string, unknown>[] = [];
let feed = '';
/** What the server says the recipient's zap target is. */
let target: unknown = { pubkey: RECIPIENT, address: ADDRESS };
/** Holds the zap target's answer back until called (null: answers at once). */
let targetGate: Promise<void> | null = null;
/** How long the server says the code may be shown. */
let showForMs = 600_000;
/** Holds the invoice's answer back until called (null: answers at once). */
let invoiceGate: Promise<void> | null = null;
vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  asked.push(key);
  if (key === 'GET /api/payment-details') return new Response(feed, { headers: { 'x-final-url': 'https://example.com/feed' } });
  if (key === 'POST /api/qr/zap-target') { if (targetGate) await targetGate; return new Response(JSON.stringify({ target })); }
  if (key === 'POST /api/qr/invoice') {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    invoiceAsks.push(body);
    if (invoiceGate) await invoiceGate;
    // An honest server: a zap only when a zap request came (it checks it; here, that it is there).
    return new Response(JSON.stringify({ id: 'q1', invoice: 'lnbc10u1pfake', recipient: 'Alice', address: ADDRESS, sats: body.sats, expiresAt: Date.now() + 600_000, expiresInMs: 600_000, showForMs, verifiable: false, zap: typeof body.zap === 'string' }));
  }
  return new Response('{"error":"Unknown"}', { status: 404 });
});

const { app } = await import('../src/lib/app.svelte.ts');
const { TipFeeds } = await import('../src/lib/feed/tip-feeds.ts');
const { memoryKV } = await import('../src/lib/kv.ts');
const BoostDialog = (await import('../src/ui/dialogs/BoostDialog.svelte')).default;
const { comments } = await import('../src/ui/comments.ts');
const FEED = 'https://example.com/feed';

const VALUE: ValueBlock = { type: 'lightning', method: 'lnaddress', recipients: [{ name: 'Alice', type: 'lnaddress', address: ADDRESS, split: 100, fee: false }] };
const episode = { id: EPISODE_ID, showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false, value: VALUE } as Episode;
const text = () => document.body.textContent ?? '';
const byKey = (key: string) => document.querySelector<HTMLElement>(`[data-key="${key}"]`);
const settle = async (ms = 20) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };
const SHOW_GUID = '7d9f5b8e-3c1a-4b2e-9f60-1a2b3c4d5e6f';
const NOTICE = 'Public on Nostr: your account, the amount and this episode.';
/** Signed in (and approved) as `user`, saved as another window would: read again from storage. */
function signInAs(user: string) {
  app.nostr.adopt({ getPublicKey: async () => user, signEvent: vi.fn(), close: vi.fn(async () => {}) } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://signer.example'], secret: null }, userPubkey: user });
  app.nostr.approve();
  app.nostrChanged();
}
/** Has the server's relay list been loaded (else only the built-in defaults are known)? */
let relaysKnown = true;
Object.defineProperty(app, 'relaysKnown', { get: () => relaysKnown, configurable: true });
let component: Record<string, unknown> | null = null;
let sign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  asked.length = 0;
  invoiceAsks.length = 0;
  localStorage.clear();
  // The show was opened from a public directory, or its comments turned on: its ids may be named.
  comments.setShowAllowed(FEED, true);
  flags.ZAPS = true;
  target = { pubkey: RECIPIENT, address: ADDRESS };
  targetGate = null;
  showForMs = 600_000;
  invoiceGate = null;
  app.accountReader = { query: async () => [] } as never; // no relay is ever asked
  signInAs(getPublicKey(listener));
  relaysKnown = true;
  app.config = { ...app.config, nostrRelays: ['wss://relay.example.com'] };
  sign = vi.fn(async (t: EventTemplate) => finalizeEvent(t, listener) as VerifiedEvent);
  app.nostr.sign = sign as never;
});
afterEach(async () => { if (component) await unmount(component); component = null; });

async function open() {
  feed = feedXml(VALUE);
  app.tipFeeds = new TipFeeds(memoryKV());
  await app.tipFeeds.confirm('https://example.com/feed', { finalUrl: 'https://example.com/feed' }, await app.tipFeeds.get('https://example.com/feed'));
  component = mount(BoostDialog, { target: document.body, props: { dialog: { kind: 'boost', episode, show: { key: 'https://example.com/feed', feedUrl: 'https://example.com/feed', title: 'Show', podcastGuid: SHOW_GUID } } as never } });
  flushSync();
  await vi.waitFor(() => { flushSync(); if (text().includes('Checking payment details')) throw new Error('still checking'); });
  await settle();
}
async function showCode() {
  byKey('boost-qr')!.click();
  await settle(40);
}
const plain = () => {
  expect(text()).toContain('Boost to Alice');
  expect(text()).not.toMatch(/\bZap\b/);
  expect(text()).not.toContain('Public on Nostr');
};

describe('a zap, when everything is there', () => {
  it('says "Zap" and, the first time, exactly what becomes public; the phone signs it; the code says "Zap"', async () => {
    await open();
    expect(text()).toContain('Zap Alice (alice@pay.example.com)');
    expect(byKey('zap-public')!.textContent).toBe(NOTICE);
    expect(byKey('boost-qr')!.textContent).toContain('Show QR code for');
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    const template = sign.mock.calls[0]![0] as EventTemplate;
    expect(template.kind).toBe(9734);
    expect(template.tags).toEqual([['relays', 'wss://relay.example.com'], ['amount', '1000000'], ['p', RECIPIENT], ['i', 'podcast:item:guid:e'], ['k', 'podcast:item:guid'], ['i', `podcast:guid:${SHOW_GUID}`], ['k', 'podcast:guid']]);
    const zap = JSON.parse(invoiceAsks[0]!.zap as string);
    expect(zap).toMatchObject({ kind: 9734, tags: template.tags });
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
    // Said once: after a zap's code has been shown, not again.
    await unmount(component!); component = null;
    await open();
    expect(text()).toContain('Zap Alice');
    expect(byKey('zap-public')).toBeNull();
  });

  it('waiting for the signer: it says so; Back stops the wait, and a late signature makes no code at all', async () => {
    // The phone signs only after Back.
    let signal: AbortSignal | undefined;
    sign.mockImplementation((t: EventTemplate, o: { signal: AbortSignal }) => { signal = o.signal; return new Promise((ok) => setTimeout(() => ok(finalizeEvent(t, listener)), 80)); });
    app.router.dialogs = [{ dialog: { kind: 'boost' } as never, returnFocus: null }]; // the dialog on top: Back reaches it
    try {
      await open();
      byKey('boost-qr')!.click();
      await settle();
      expect(byKey('zap-signing')!.textContent).toContain('Approve the zap on your phone');
      app.router.leaving(); // Back
      expect(signal?.aborted).toBe(true);
      await settle(150);
      expect(invoiceAsks).toEqual([]); // neither a zap nor a plain code
    } finally { app.router.dialogs = []; }
  });
});

describe('only what may be public', () => {
  it('a show not known to be public (added by address): no episode or show id, and the notice doesn’t say "this episode"', async () => {
    comments.setShowAllowed(FEED, false);
    await open();
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account and the amount.');
    await showCode();
    const template = sign.mock.calls[0]![0] as EventTemplate;
    expect(template.tags.map((t) => t[0])).toEqual(['relays', 'amount', 'p']);
  });

  it('only relays with a path: never "Zap", nothing signed', async () => {
    app.config = { ...app.config, nostrRelays: ['wss://relay.example.com/invite/synthetic-relay-code'] };
    await open();
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });
});

/** Opens the message editor, types `text` and presses Done; returns the hint it showed. */
async function typeMessage(text: string): Promise<string> {
  const opened = vi.spyOn(app.router, 'openDialog').mockReturnValue();
  try {
    [...document.querySelectorAll<HTMLElement>('button')].find((b) => /Add a message|“/.test(b.textContent ?? ''))!.click();
    const dialog = opened.mock.calls[0]![0] as Extract<Dialog, { kind: 'keyboard' }>;
    void dialog.onSubmit(text, new AbortController().signal);
    await settle();
    return dialog.hint ?? '';
  } finally { opened.mockRestore(); }
}

describe('permission for the ids, withdrawn while the dialog is open', () => {
  it('withdrawn in storage (another tab): read again before signing, and the ids are left out', async () => {
    await open();
    expect(byKey('zap-public')!.textContent).toBe(NOTICE); // "this episode", as it stood
    localStorage.removeItem(`sofa-podcasts:comments:show:${FEED}`); // nothing here has heard yet
    await showCode();
    const template = sign.mock.calls[0]![0] as EventTemplate;
    expect(template.tags.map((t) => t[0])).toEqual(['relays', 'amount', 'p']);
  });

  it('withdrawn here: the notice drops "this episode" at once', async () => {
    await open();
    comments.setShowAllowed(FEED, false);
    await settle();
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account and the amount.');
  });
});

describe('the ids signed are those of the notice on screen', () => {
  it('not in storage when the notice showed, back before OK (its notification not come yet): the notice said none, so none are signed', async () => {
    localStorage.removeItem(`sofa-podcasts:comments:show:${FEED}`); // allowed here still; another tab took it back
    await open();
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account and the amount.');
    localStorage.setItem(`sofa-podcasts:comments:show:${FEED}`, 'true'); // and gave it again: nothing here has heard
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    expect((sign.mock.calls[0]![0] as EventTemplate).tags.map((t) => t[0])).toEqual(['relays', 'amount', 'p']);
    expect((JSON.parse(invoiceAsks[0]!.zap as string) as EventTemplate).tags.some((t) => t[0] === 'i')).toBe(false);
  });
});

describe('the relays', () => {
  it('until the configured relay list is known, it stays a Boost: the built-in ones are never named', async () => {
    relaysKnown = false;
    await open();
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });
});

describe('the notice, by what it has said', () => {
  it('a first zap named no ids; the next would name them: the notice is said again', async () => {
    comments.setShowAllowed(FEED, false);
    await open();
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account and the amount.');
    await showCode();
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
    await unmount(component!); component = null;
    // The same, again: nothing new, nothing said.
    await open();
    expect(byKey('zap-public')).toBeNull();
    await unmount(component!); component = null;
    comments.setShowAllowed(FEED, true);
    await open();
    expect(byKey('zap-public')!.textContent).toBe(NOTICE);
    await showCode();
    expect((sign.mock.calls[1]![0] as EventTemplate).tags.filter((t) => t[0] === 'i')).toHaveLength(2);
    await unmount(component!); component = null;
    await open();
    expect(byKey('zap-public')).toBeNull();
  });

  it('a message, when no zap has carried one yet: said again', async () => {
    await open();
    await showCode();
    await unmount(component!); component = null;
    await open();
    expect(byKey('zap-public')).toBeNull();
    await typeMessage('Great show');
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account, the amount, your message and this episode.');
  });
});

describe('while the phone signs', () => {
  it('permission for the ids withdrawn (another tab): that signature isn’t used; it goes as a plain boost', async () => {
    await open();
    sign.mockImplementation(async (t: EventTemplate) => { localStorage.removeItem(`sofa-podcasts:comments:show:${FEED}`); return finalizeEvent(t, listener); });
    await showCode();
    expect((sign.mock.calls[0]![0] as EventTemplate).tags.filter((t) => t[0] === 'i')).toHaveLength(2);
    expect(invoiceAsks).toHaveLength(1);
    expect(invoiceAsks[0]).not.toHaveProperty('zap'); // the recipient never sees the ids
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it('the feed confirmed for tips changed (another dialog): nothing is sent, and it says so', async () => {
    await open();
    sign.mockImplementation(async (t: EventTemplate) => {
      await app.tipFeeds.confirm('https://example.com/feed', { finalUrl: 'https://example.com/other-feed' }, await app.tipFeeds.get('https://example.com/feed'));
      return finalizeEvent(t, listener);
    });
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(invoiceAsks).toEqual([]); // the old recipient receives nothing
    expect(text()).toContain('The feed confirmed for this show’s tips changed.');
    expect(byKey('qr-kind')).toBeNull();
  });

  it('declined after the feed changed (another dialog): nothing is sent, not even a plain boost', async () => {
    await open();
    sign.mockImplementation(async () => {
      await app.tipFeeds.confirm('https://example.com/feed', { finalUrl: 'https://example.com/other-feed' }, await app.tipFeeds.get('https://example.com/feed'));
      throw new Error('declined on the phone');
    });
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(invoiceAsks).toEqual([]); // the old recipient receives nothing
    expect(text()).toContain('The feed confirmed for this show’s tips changed.');
  });

  it('declined, and nothing changed: it goes as a plain boost', async () => {
    await open();
    sign.mockImplementation(async () => { throw new Error('declined on the phone'); });
    await showCode();
    expect(invoiceAsks).toHaveLength(1);
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it('posting approval withdrawn (another window), same pairing: that signature isn’t used', async () => {
    await open();
    sign.mockImplementation(async (t: EventTemplate) => {
      const saved = JSON.parse(localStorage.getItem('sofa-podcasts:nostr')!) as { settings: { approvedAt: number | null } };
      saved.settings.approvedAt = null; // the same session, only no longer approved; not yet heard here
      localStorage.setItem('sofa-podcasts:nostr', JSON.stringify(saved));
      return finalizeEvent(t, listener);
    });
    await showCode();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(invoiceAsks).toHaveLength(1);
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });

  it('signed in as someone else (another window): that signature isn’t used, no code is asked for, and the dialog goes', async () => {
    await open();
    sign.mockImplementation(async (t: EventTemplate) => { signInAs(getPublicKey(generateSecretKey())); return finalizeEvent(t, listener); });
    await showCode();
    expect(invoiceAsks).toHaveLength(0);
    expect(byKey('qr-kind')).toBeNull();
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
  });

  it('signed in as someone else before signing (stored, not yet heard): the signer isn’t asked', async () => {
    await open();
    const get = app.tipFeeds.get.bind(app.tipFeeds);
    app.tipFeeds.get = (async (key: string) => {
      localStorage.setItem('sofa-podcasts:nostr', JSON.stringify({ session: { clientSecret: 'd'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://signer.example'], secret: null }, userPubkey: getPublicKey(generateSecretKey()) }, settings: { approvedAt: 1, shareStatus: false } }));
      return get(key);
    }) as typeof app.tipFeeds.get;
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0] ?? {}).not.toHaveProperty('zap');
  });
});

describe('permission for the ids, granted while OK is being handled', () => {
  it('granted during the feed check (another tab): the ids shown at OK were none, so none are signed', async () => {
    comments.setShowAllowed(FEED, false);
    await open();
    expect(byKey('zap-public')!.textContent).toBe('Public on Nostr: your account and the amount.');
    // The feed check on the way is slow; the permission comes during it.
    const get = app.tipFeeds.get.bind(app.tipFeeds);
    app.tipFeeds.get = (async (key: string) => { comments.setShowAllowed(FEED, true); await new Promise((r) => setTimeout(r, 30)); return get(key); }) as typeof app.tipFeeds.get;
    byKey('boost-qr')!.click();
    await settle(100);
    const template = sign.mock.calls[0]![0] as EventTemplate;
    expect(template.tags.map((t) => t[0])).toEqual(['relays', 'amount', 'p']);
  });
});

describe('a message is signed only if its editor said it could be public', () => {
  it('edited while the zap target is still being looked up: the editor says it may be public; then it is a zap', async () => {
    let release!: () => void;
    targetGate = new Promise((r) => { release = r; });
    await open();
    expect(await typeMessage('Great show')).toBe('Optional. The podcaster sees it, and if this becomes a zap it is also public on Nostr with your account.');
    release();
    await settle(40);
    expect(text()).toContain('Zap Alice');
    await showCode();
    expect((sign.mock.calls[0]![0] as EventTemplate).content).toBe('Great show');
  });

  it('edited when it couldn’t be a zap (the editor said only the podcaster): it never becomes one, even if it later could', async () => {
    app.nostrApproved = false;
    await open();
    expect(await typeMessage('Great show')).toBe('Optional. The podcaster sees it with your boost, if their wallet takes messages.');
    app.nostrApproved = true; // approved in another tab, say: the lookup runs, and the target comes
    await settle(60);
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    // Edited again, now that the editor says so: it can be a zap.
    byKey('boost-qr-done')!.click();
    await settle();
    expect(await typeMessage('Great show')).toBe('Optional. As a zap it is public on Nostr, with your account, as well as going to the podcaster.');
    expect(text()).toContain('Zap Alice');
  });
});

describe('what the screen said is what happens', () => {
  it('OK pressed while it said "Boost to": never signed, even if the zap target arrives on the way', async () => {
    let release!: () => void;
    targetGate = new Promise((r) => { release = r; });
    await open();
    plain(); // the target hasn't come yet
    // The feed check on the way is slow; the target comes during it.
    const get = app.tipFeeds.get.bind(app.tipFeeds);
    app.tipFeeds.get = (async (key: string) => { release(); await new Promise((r) => setTimeout(r, 40)); return get(key); }) as typeof app.tipFeeds.get;
    byKey('boost-qr')!.click();
    await settle(120);
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    // The target did come on the way: back on the choice, it now says "Zap".
    byKey('boost-qr-done')!.click();
    await settle();
    expect(text()).toContain('Zap Alice');
  });

  it('a message: the editor says it is public as a zap (and only then)', async () => {
    const opened = vi.spyOn(app.router, 'openDialog').mockReturnValue();
    try {
      await open();
      [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.includes('Add a message'))!.click();
      expect((opened.mock.calls[0]![0] as { hint: string }).hint).toBe('Optional. As a zap it is public on Nostr, with your account, as well as going to the podcaster.');
      await unmount(component!); component = null;
      app.nostrApproved = false;
      await open();
      [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.includes('Add a message'))!.click();
      expect((opened.mock.calls[1]![0] as { hint: string }).hint).toBe('Optional. The podcaster sees it with your boost, if their wallet takes messages.');
    } finally { opened.mockRestore(); }
  });

  it('the code’s time starts when the invoice is asked for, not while the phone signs', async () => {
    // 1.2 s to sign, and a code that may be shown for 2 s: 2 s from the invoice, not 0.8 s.
    sign.mockImplementation((t: EventTemplate) => new Promise((ok) => setTimeout(() => ok(finalizeEvent(t, listener) as VerifiedEvent), 1200)));
    showForMs = 2000;
    await open();
    byKey('boost-qr')!.click();
    await settle(1300);
    expect(text()).not.toContain('too little time left');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
  });
});

describe('a plain boost ("Boost to") whenever anything is missing', () => {
  it('ZAPS off: no zap target asked, nothing signed', async () => {
    flags.ZAPS = false;
    await open();
    plain();
    await showCode();
    expect(asked).not.toContain('POST /api/qr/zap-target');
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });

  it.each<[string, () => void]>([
    ['no signer paired', () => { app.nostrPaired = false; }],
    ['posting not approved', () => { app.nostrApproved = false; }],
  ])('%s: the zap target isn’t even asked, and nothing is signed', async (_why, set) => {
    set();
    await open();
    plain();
    await showCode();
    expect(asked).not.toContain('POST /api/qr/zap-target');
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it.each<[string, unknown]>([
    ['the address doesn’t take zaps', null],
    ['a target for another address', { pubkey: RECIPIENT, address: 'bob@pay.example.com' }],
  ])('%s: nothing signed', async (_why, t) => {
    target = t;
    await open();
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
  });

  it('no wss relay to name: it never says "Zap", and nothing is signed', async () => {
    app.config = { ...app.config, nostrRelays: ['ws://relay.example.com'] };
    await open();
    await settle(40);
    plain();
    await showCode();
    expect(sign).not.toHaveBeenCalled();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it('the signer refuses: the code is a plain boost, said as one, with no error', async () => {
    sign.mockRejectedValue(new Error('rejected on the phone'));
    await open();
    await showCode();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(text()).not.toContain('rejected');
    // A signer paired before zaps came may never have been allowed to sign one: it says how to fix that.
    expect(byKey('zap-fallback')!.textContent).toBe('This code is a plain boost: your phone didn’t sign the zap. If your phone didn’t ask you, sign out here on the TV and sign in again, then approve on your phone, to allow zaps.');
    // No zap shown: the notice is still due next time.
    expect(localStorage.getItem('sofa-podcasts:zap-public-seen')).toBeNull();
  });

  it('the server makes it a plain boost after all (zap: false): the code says "Boost to"', async () => {
    await open();
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      const res = await realFetch(path, init);
      if (!path.startsWith('/api/qr/invoice')) return res;
      return new Response(JSON.stringify({ ...(await res.json()), zap: false }));
    });
    try {
      await showCode();
    } finally { vi.stubGlobal('fetch', realFetch); }
    expect(sign).toHaveBeenCalledTimes(1);
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(localStorage.getItem('sofa-podcasts:zap-public-seen')).toBeNull();
    expect(byKey('zap-fallback')).toBeNull(); // nothing to say: the address doesn't take zaps after all
  });

  /** The invoice the server answers with, made a plain boost the recipient refused as a zap. */
  async function showRefusedCode() {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      const res = await realFetch(path, init);
      if (!path.startsWith('/api/qr/invoice')) return res;
      return new Response(JSON.stringify({ ...(await res.json()), zap: false, zapRefused: true }));
    });
    try {
      await showCode();
    } finally { vi.stubGlobal('fetch', realFetch); }
  }

  it('the recipient’s server didn’t accept the zap (zapRefused): a plain boost, and it says why', async () => {
    await open();
    await showRefusedCode();
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(byKey('zap-fallback')!.textContent).toBe('This code is a plain boost, not a zap: the recipient’s server didn’t accept the zap.');
  });

  it('zapRefused with a message: it also says the message may be cut short or left out (the comment rules)', async () => {
    await open();
    await typeMessage('Great show');
    await showRefusedCode();
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
    expect(byKey('zap-fallback')!.textContent).toBe('This code is a plain boost, not a zap: the recipient’s server didn’t accept the zap. Your message may be shortened or left out.');
  });

  it('a zap that went through says nothing of the kind', async () => {
    await open();
    await showCode();
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
    expect(byKey('zap-fallback')).toBeNull();
  });
});

describe('signed in as another account while the dialog is open (a zap is only ever for the account it was opened for)', () => {
  const ZAP_PHONE_AWAY = 'This code is a plain boost: your phone didn’t answer. If you removed Sofa from your signer, pair again.';
  const ZAP_NOT_SIGNED = 'This code is a plain boost: your phone didn’t sign the zap. If your phone didn’t ask you, sign out here on the TV and sign in again, then approve on your phone, to allow zaps.';
  const OTHER = getPublicKey(generateSecretKey());
  afterEach(() => { while (app.nostrPaired) app.unpairNostr(); signInAs(getPublicKey(listener)); });

  it('switched while the invoice is being asked for: the zap code that comes back is never shown, and the dialog goes', async () => {
    let answer!: () => void;
    invoiceGate = new Promise((r) => { answer = r; });
    await open();
    byKey('boost-qr')!.click();
    await settle(40);
    expect(JSON.parse(invoiceAsks[0]!.zap as string).pubkey).toBe(getPublicKey(listener)); // a zap signed as A is on its way
    signInAs(OTHER); // B, as another window would (read again from storage)
    answer();
    await settle(40);
    expect(byKey('qr-kind')).toBeNull();
    expect(document.querySelector('[data-key="boost-qr-done"]')).toBeNull();
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
  });

  it('a late answer is dropped even before this window has heard of the switch (read again from storage)', async () => {
    let answer!: () => void;
    invoiceGate = new Promise((r) => { answer = r; });
    await open();
    byKey('boost-qr')!.click();
    await settle(40);
    // Another window signs in as B: only storage knows yet.
    const other = JSON.parse(localStorage.getItem('sofa-podcasts:nostr')!) as { session: { userPubkey: string; clientSecret: string } };
    localStorage.setItem('sofa-podcasts:nostr', JSON.stringify({ ...other, session: { ...other.session, userPubkey: OTHER, clientSecret: 'd'.repeat(64) } }));
    answer();
    await settle(40);
    expect(byKey('qr-kind')).toBeNull();
  });

  it.each([['signed', false], ['declined: a plain boost', true]] as const)('saved as B during the last feed check (after the invoice came back, not heard yet), the zap %s: the code is never shown', async (_how, declined) => {
    if (declined) sign.mockRejectedValue(new Error('declined on the phone'));
    await open();
    const get = app.tipFeeds.get.bind(app.tipFeeds);
    let calls = 0;
    app.tipFeeds.get = (async (key: string) => {
      // The check after the invoice (the last wait before it is shown): another window saves B.
      if (invoiceAsks.length && ++calls === 1) {
        const stored = JSON.parse(localStorage.getItem('sofa-podcasts:nostr')!) as { session: { userPubkey: string; clientSecret: string } };
        localStorage.setItem('sofa-podcasts:nostr', JSON.stringify({ ...stored, session: { ...stored.session, userPubkey: OTHER, clientSecret: 'd'.repeat(64) } }));
      }
      return get(key);
    }) as typeof app.tipFeeds.get;
    await showCode();
    expect(invoiceAsks).toHaveLength(1);
    expect(!!invoiceAsks[0]!.zap).toBe(!declined);
    expect(calls).toBeGreaterThan(0);
    expect(byKey('qr-kind')).toBeNull();
  });

  it('declined, and still the same account: the plain boost is shown as before', async () => {
    sign.mockRejectedValue(new Error('declined on the phone'));
    await open();
    await showCode();
    expect(invoiceAsks[0]).not.toHaveProperty('zap');
    expect(byKey('qr-kind')!.textContent).toMatch(/^Boost to Alice/);
  });

  it('switched while a zap code is on screen: the code goes at once', async () => {
    await open();
    await showCode();
    expect(byKey('qr-kind')!.textContent).toMatch(/^Zap Alice/);
    signInAs(OTHER);
    await settle();
    expect(byKey('qr-kind')).toBeNull();
    expect(app.toasts.map((t) => t.text)).toContain('Signed-in account changed');
  });

  it('what the plain-boost note says is this attempt’s: a time-out, then a no on the phone, says no', async () => {
    // The real client this time, so the first attempt really marks the account "Phone not answering".
    const signEvent = vi.fn()
      .mockRejectedValueOnce(new Error('nostr-tools/nip46: timeout after 45000ms waiting for "sign_event"'))
      .mockRejectedValueOnce(new Error('declined on the phone'));
    app.nostr.adopt({ getPublicKey: async () => getPublicKey(listener), signEvent, close: vi.fn(async () => {}) } as never, { clientSecret: 'e'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: ['wss://signer.example'], secret: null }, userPubkey: getPublicKey(listener) });
    app.nostrChanged();
    delete (app.nostr as unknown as Record<string, unknown>).sign;
    await open();
    await showCode();
    expect(byKey('zap-fallback')!.textContent).toBe(ZAP_PHONE_AWAY);
    expect(app.nostrAccounts.find((a) => a.active)!.notAnswering).toBe(true); // the menu's mark stays
    byKey('boost-qr-done')!.click();
    await settle();
    await showCode();
    expect(signEvent).toHaveBeenCalledTimes(2);
    // Declined this time: said as a no, not as the phone not answering (the mark is the menu's).
    expect(byKey('zap-fallback')!.textContent).toBe(ZAP_NOT_SIGNED);
  });
});
