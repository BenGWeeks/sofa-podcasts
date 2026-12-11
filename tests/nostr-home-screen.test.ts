// Home's rows from Nostr on screen, in the whole app: where they are, what a tile says, and where
// OK goes. The rows' contents are set directly (what is read is tests/nostr-home.test.ts).
import { flushSync, mount, unmount } from 'svelte';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NostrEpisode } from '../src/lib/nostr-home.svelte.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const FEED = 'https://feeds.example.com/show';
const RSS = `<rss version="2.0"><channel><title>The Show</title><item><title>The One</title><guid>ep-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item><item><title>Another</title><guid>ep-2</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
// A feed whose publisher turned comments off on one episode (podcast:socialInteract "disabled").
const RSS_OFF = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Off Show</title><item><title>Quiet one</title><guid>ep-1</guid><podcast:socialInteract protocol="disabled"/><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/></item></channel></rss>`;
// What the "off" feed says now (a later read may no longer have the episode at all).
let offRss = RSS_OFF;
// Feeds the replays below serve, by address (each its own, so no test's no stands for another's),
// and a gate that holds their answer back until a test lets it go.
const served = new Map<string, string>();
/** Feeds the server refuses as past its size limit (413), as it does a 21 MB archive. */
const tooBig = new Set<string>();
let gate: Promise<void> = Promise.resolve();
/** A feed with or without a podcast:guid (`guid` undefined: none, matched to a show only by Home): `showOff`, the whole show's no; each item's own. */
const feedXml = (guid: string | undefined, items: { guid: string; off?: boolean }[], showOff = false) => `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Replay</title>${guid ? `<podcast:guid>${guid}</podcast:guid>` : ''}${showOff ? '<podcast:socialInteract protocol="disabled"/>' : ''}${items.map((i) => `<item><title>T ${i.guid}</title><guid>${i.guid}</guid>${i.off ? '<podcast:socialInteract protocol="disabled"/>' : ''}<enclosure url="https://example.com/${i.guid}.mp3" type="audio/mpeg" length="1"/></item>`).join('')}</channel></rss>`;
vi.stubGlobal('fetch', async (path: string) => {
  const url = new URL(path, 'http://app');
  const asked = url.searchParams.get('url');
  if (url.pathname === '/api/fetch' && asked && tooBig.has(asked)) return new Response(JSON.stringify({ error: 'That is too large' }), { status: 413 });
  if (url.pathname === '/api/fetch' && asked && served.has(asked)) { await gate; return new Response(served.get(asked)); }
  // Podcast Index can be asked (the rows show only then); it knows nothing here.
  if (url.pathname === '/api/config') return Promise.resolve(new Response(JSON.stringify({ discovery: 'podcastindex', sources: { apple: false, lightning: true }, nostrRelays: [], dictation: false, version: 't' })));
  if (url.pathname === '/api/lightning') return Promise.resolve(new Response(JSON.stringify({ results: [] })));
  if (url.pathname === '/api/fetch') return Promise.resolve(new Response(url.searchParams.get('url')?.includes('/off') ? offRss : RSS));
  return Promise.resolve(new Response('{}', { status: 404 }));
});
// No relay is ever reached: every connection fails at once.
vi.stubGlobal('WebSocket', class { readyState = 3; onerror: ((e: unknown) => void) | null = null; constructor() { queueMicrotask(() => this.onerror?.({})); } send() {} close() {} });
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
const rect = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
Element.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
Element.prototype.scrollTo = Element.prototype.scrollBy = () => undefined;
HTMLMediaElement.prototype.play = async () => undefined;
HTMLMediaElement.prototype.pause = HTMLMediaElement.prototype.load = () => undefined;

const { app } = await import('../src/lib/app.svelte.ts');
const { nostrHome } = await import('../src/ui/nostr-home.ts');
const { comments } = await import('../src/ui/comments.ts');
const App = (await import('../src/ui/App.svelte')).default;
let component: Record<string, unknown>;
const settle = async (ms = 80) => { await new Promise((r) => setTimeout(r, ms)); flushSync(); };

const ME = 'a'.repeat(64);
const episode = (item: string, extra: Partial<NostrEpisode> = {}): NostrEpisode => ({
  key: `guid:${item}`, from: 'index', feedUrl: FEED, showGuid: 'aaaaaaaa-1111-5111-8111-111111111111', showTitle: 'The Show', image: '', itemGuid: item, title: item === 'ep-1' ? 'The One' : 'Another',
  count: 3, latest: 1, people: [{ pubkey: 'b'.repeat(64), author: { name: 'Friend <b>bold</b>', picture: '' } }], ...extra,
});

beforeAll(async () => {
  component = mount(App, { target: document.body });
  await settle(300);
});
afterAll(() => unmount(component));

describe('Home’s rows from Nostr', () => {
  it('On Nostr now: the episode and its comment count; From people you follow only when signed in', async () => {
    nostrHome.everyone = [episode('ep-1'), episode('ep-2', { count: 1 })];
    nostrHome.friends = [episode('ep-1')];
    nostrHome.friendsOf = ME;
    await settle();
    const now = document.querySelector('[data-row="nostr-now"]')!;
    expect(now.querySelector('h2')!.textContent).toBe('On Nostr now');
    expect([...now.querySelectorAll('[data-focusable]')].map((t) => `${t.querySelector('.t')!.textContent} / ${t.querySelector('.s')!.textContent}`)).toEqual(['The One / 3 comments', 'Another / 1 comment']);
    expect(document.querySelector('[data-row="nostr-follows"]')).toBeNull(); // signed out
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle(); // its own look (no relays here: nothing) is over
    nostrHome.friends = [episode('ep-1')];
    nostrHome.friendsOf = ME;
    await settle();
    const follows = document.querySelector('[data-row="nostr-follows"]')!;
    expect(follows.querySelector('h2')!.textContent).toBe('From people you follow');
    expect(follows.textContent).toContain('Friend <b>bold</b>'); // plain text
    expect(follows.querySelector('b')).toBeNull();
    app.unpairNostr();
    await settle();
    expect(document.querySelector('[data-row="nostr-follows"]')).toBeNull();
  });

  it('switched off: no row', async () => {
    nostrHome.everyone = [episode('ep-1')];
    comments.setEnabled(false);
    await settle();
    expect(document.querySelector('[data-row="nostr-now"]')).toBeNull();
    comments.setEnabled(true);
    await settle();
    expect(document.querySelector('[data-row="nostr-now"]')).not.toBeNull();
  });

  it('OK on a tile opens the show and the episode itself', async () => {
    nostrHome.everyone = [episode('ep-2', { count: 1 })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-2"]')!.click();
    await settle(200);
    expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: FEED });
    const top = app.router.dialogs.at(-1)!.dialog;
    expect(top.kind).toBe('episode');
    expect(top.kind === 'episode' && top.episode.title).toBe('Another');
    expect(comments.isListed(FEED)).toBe(true); // named by a directory: a public show
  });

  it('a note no one could name, from someone you follow: its words, who and when on the tile; OK opens the note, plain text, nothing made up. Not shown to strangers', async () => {
    app.router.closeDialogsFrom(0);
    await settle();
    app.router.openTab({ name: 'home' });
    await settle();
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle();
    const who = { pubkey: 'c'.repeat(64), author: { name: 'Someone', picture: '' } };
    const text = 'Loved this one <script>x</script>\nSecond line';
    const note = episode('ep-9', { from: 'note', feedUrl: '', showTitle: '', title: '', people: [who], note: { who, text, at: Math.floor(Date.now() / 1000) - 120 } });
    nostrHome.everyone = [note];
    nostrHome.friends = [note];
    nostrHome.friendsOf = ME;
    await settle();
    // Its show isn't matched to any feed, so its publisher's no can't be checked: On Nostr now leaves it out.
    expect(document.querySelector('[data-key="home-nostr-guid:ep-9"]')).toBeNull();
    const tile = document.querySelector<HTMLElement>('[data-key="home-follows-guid:ep-9"]')!;
    expect(tile.querySelector('.words')!.textContent).toBe(text);
    expect(tile.querySelector('script')).toBeNull();
    expect(tile.textContent).toContain('Someone');
    expect(tile.textContent).toContain('2 min ago');
    tile.click();
    await settle();
    const top = app.router.dialogs.at(-1)!.dialog;
    expect(top.kind).toBe('nostr-note');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('[data-note-text]')!.textContent).toBe(text);
    expect(dialog.textContent).toContain('About a podcast episode this TV can’t name');
    expect(dialog.querySelector('[data-key="note-open-show"]')).toBeNull(); // no show known: nothing to open
    expect(app.router.current.screen.name).toBe('home');
    app.router.closeDialog();
    await settle();
    app.unpairNostr();
    await settle();
  });

  it('a long note (ten lines of 59 CJK characters): its text is a focusable region the remote scrolls with Up/Down, the buttons outside it', async () => {
    app.router.closeDialogsFrom(0);
    await settle();
    app.router.openTab({ name: 'home' });
    await settle();
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle();
    const who = { pubkey: 'c'.repeat(64), author: { name: 'Someone', picture: '' } };
    const text = Array.from({ length: 10 }, (_, i) => '這一集真的很好聽'.repeat(8).slice(0, 58) + String(i)).join('\n');
    const note = episode('ep-long', { from: 'note', feedUrl: '', showTitle: '', title: '', people: [who], note: { who, text, at: Math.floor(Date.now() / 1000) - 120 } });
    nostrHome.everyone = [note];
    nostrHome.friends = [note];
    nostrHome.friendsOf = ME;
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-follows-guid:ep-long"]')!.click();
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    const region = dialog.querySelector<HTMLElement>('[data-note-text]')!;
    expect(region.textContent).toBe(text);
    expect(region.hasAttribute('data-focusable')).toBe(true);
    expect(region.tabIndex).toBe(0);
    for (const button of dialog.querySelectorAll('button')) expect(region.contains(button)).toBe(false);
    // Taller than it is shown (jsdom lays nothing out: as the TV would).
    Object.defineProperty(region, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(region, 'clientHeight', { value: 400, configurable: true });
    region.dispatchEvent(new Event('scroll'));
    await settle();
    expect(dialog.textContent).toContain('▼ Scroll');
    const scrolled = vi.spyOn(region, 'scrollBy');
    region.focus();
    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    region.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(scrolled).toHaveBeenCalledWith({ top: 240, behavior: 'smooth' });
    // At the end: Down moves focus on, as usual (not taken by the text).
    region.scrollTop = 1600;
    region.dispatchEvent(new Event('scroll'));
    await settle();
    const atEnd = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    scrolled.mockClear();
    region.dispatchEvent(atEnd);
    expect(scrolled).not.toHaveBeenCalled();
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    region.dispatchEvent(up);
    expect(scrolled).toHaveBeenCalledWith({ top: -240, behavior: 'smooth' });
    app.router.closeDialog();
    await settle();
    app.unpairNostr();
    await settle();
  });

  it('a note on a show the library has: “Open the show” opens it, and the episode if its feed has it; the show stays as it was', async () => {
    const OWN = 'https://own.example.com/feed';
    const who = { pubkey: 'c'.repeat(64), author: { name: 'Someone', picture: '' } };
    nostrHome.everyone = [episode('ep-1', { from: 'note', feedUrl: OWN, showTitle: 'The Show', title: '', people: [who], note: { who, text: 'Worth a listen', at: 1 } })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-1"]')!.click();
    await settle();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('About an episode of The Show');
    document.querySelector<HTMLElement>('[data-key="note-open-show"]')!.click();
    await settle(300);
    expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: OWN });
    const top = app.router.dialogs.at(-1)!.dialog;
    expect(top.kind === 'episode' && top.episode.title).toBe('The One');
    expect(comments.isListed(OWN)).toBe(false); // not named by a directory: not taken as public
  });

  const toHome = async () => { app.router.closeDialogsFrom(0); await settle(); app.router.openTab({ name: 'home' }); await settle(); };
  const who = { pubkey: 'c'.repeat(64), author: { name: 'Someone', picture: '' } };
  const unnamed = (item: string, more: Partial<NostrEpisode> = {}) => episode(item, { from: 'note', feedUrl: '', showTitle: '', title: '', people: [who], note: { who, text: `Words about ${item}`, at: 1 }, ...more });

  it('an open note closes when comments are switched off, and its words go with it', async () => {
    await toHome();
    nostrHome.everyone = [unnamed('ep-7', { feedUrl: 'https://own.example.com/seven', showTitle: 'The Show' })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-7"]')!.click();
    await settle();
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('nostr-note');
    comments.setEnabled(false); // as another window would
    await settle(200);
    expect(app.router.dialogs).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Words about ep-7');
    comments.setEnabled(true);
    await settle();
  });

  it('an open note closes when its show’s publisher says no', async () => {
    await toHome();
    const OWN = 'https://own.example.com/denied';
    nostrHome.everyone = [unnamed('ep-8', { feedUrl: OWN, showTitle: 'The Show' })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-8"]')!.click();
    await settle();
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('nostr-note');
    comments.notePublisher(OWN, true);
    await settle(200);
    expect(app.router.dialogs).toHaveLength(0);
    comments.notePublisher(OWN, false);
  });

  it('a note opened from the friends row closes when that account signs out', async () => {
    await toHome();
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle();
    nostrHome.friends = [unnamed('ep-6')];
    nostrHome.friendsOf = ME;
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-follows-guid:ep-6"]')!.click();
    await settle();
    const top = app.router.dialogs.at(-1)?.dialog;
    expect(top?.kind === 'nostr-note' && top.account).toBe(ME);
    app.unpairNostr();
    await settle(200);
    expect(app.router.dialogs.some((d) => d.dialog.kind === 'nostr-note')).toBe(false);
  });

  const savedCard = (item: string) => {
    const show = { key: FEED, feedUrl: FEED, title: 'The Show', author: '', image: '', description: '', link: '' };
    const saved = { id: `${FEED}\u0001${item}`, showKey: FEED, guid: item, title: `Kept ${item}`, description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/k.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
    return { card: episode(item, { from: 'local', title: `Kept ${item}`, saved: { episode: saved, show } }), saved, show };
  };

  it('a held episode closes by who it is: a Boost or Share opened over it goes with it, and nothing else', async () => {
    for (const over of ['boost', 'share'] as const) {
      await toHome();
      if (over === 'share') {
        app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
        app.nostrChanged();
        await settle();
      }
      const { card, saved, show } = savedCard(`held-${over}`);
      nostrHome.everyone = [card];
      await settle();
      document.querySelector<HTMLElement>(`[data-key="home-nostr-guid:held-${over}"]`)!.click();
      await settle(200);
      app.router.openDialog(over === 'boost' ? { kind: 'boost', episode: saved, show } : { kind: 'share', episode: saved, show, pairing: app.pairing });
      await settle(100);
      expect(app.router.dialogs.map((d) => d.dialog.kind)).toEqual(['episode', over]);
      comments.setEnabled(false);
      await settle(300);
      expect(app.router.dialogs).toHaveLength(0); // both: never the top one alone, leaving the episode
      comments.setEnabled(true);
      if (over === 'share') { app.unpairNostr(); await settle(); }
    }
  });

  it('an episode dialog from a card closes when its show’s publisher says no', async () => {
    await toHome();
    const { card } = savedCard('pub-no');
    nostrHome.everyone = [card];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:pub-no"]')!.click();
    await settle(200);
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('episode');
    comments.notePublisher(FEED, true);
    await settle(200);
    expect(app.router.dialogs).toHaveLength(0);
    comments.notePublisher(FEED, false);
  });

  it('a card whose feed, read on opening, says no to comments on that episode: not opened (a short toast), and the card goes', async () => {
    await toHome();
    const OFF = 'https://feeds.example.com/off';
    nostrHome.everyone = [episode('ep-1', { feedUrl: OFF, showTitle: 'Off Show', title: 'Quiet one' })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-1"]')!.click();
    await settle(300);
    expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: OFF });
    expect(app.router.dialogs).toHaveLength(0); // never flashed open
    expect(app.toasts.map((t) => t.text)).toContain('The podcaster turned comments off for that episode');
    expect(nostrHome.shownEveryone).toEqual([]);
  });

  it('that no is kept: a later read of the feed without the episode, and the note sent again, doesn’t bring the card back', async () => {
    await toHome();
    const OFF = 'https://feeds.example.com/off-again'; // a feed this TV hasn't read yet: the card shows
    const card = episode('ep-1', { feedUrl: OFF, showTitle: 'Off Show', title: 'Quiet one', showGuid: 'cccccccc-3333-5333-8333-333333333333' });
    nostrHome.everyone = [card];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-1"]')!.click();
    await settle(300);
    expect(app.toasts.map((t) => t.text)).toContain('The podcaster turned comments off for that episode');
    expect(nostrHome.shownEveryone).toEqual([]);
    // The feed read again, now without that episode (so no feed says no to it any more).
    offRss = RSS_OFF.replace(/<item>.*<\/item>/s, '<item><title>Newer</title><guid>ep-9</guid><enclosure url="https://example.com/9.mp3" type="audio/mpeg" length="1"/></item>');
    try {
      await app.library.openShow(OFF);
      expect(app.library.episodes[OFF]!.map((x) => x.guid)).toEqual(['ep-9']);
      nostrHome.everyone = [{ ...card }]; // as a refresh would bring the note back
      await settle();
      expect(nostrHome.shownEveryone).toEqual([]);
      expect(document.querySelector('[data-key="home-nostr-guid:ep-1"]')).toBeNull();
    } finally { offRss = RSS_OFF; }
  });

  describe('a no read from the feed is kept, however the read came about (a later read without the episode can’t bring the card back)', () => {
    /** The feed read again, now without the episode or any no; then the note sent again, as a refresh would. */
    async function readAgainAndResend(feed: string, guid: string | undefined, card: NostrEpisode) {
      served.set(feed, feedXml(guid, [{ guid: 'ep-9' }]));
      await app.library.openShow(feed);
      expect(app.library.episodes[feed]!.map((x) => x.guid)).toEqual(['ep-9']);
      nostrHome.everyone = [{ ...card }];
      await settle();
      expect(nostrHome.shownEveryone).toEqual([]);
    }

    it('a saved card whose show’s no was saved (an earlier session’s read): not opened, said so, and kept', async () => {
      await toHome();
      const FEED_Q = 'https://quiet.example.com/feed', GUID = '11111111-7777-5777-8777-777777777777';
      // The one gate's word on the show is the store's saved no (as for Details), never a show copy.
      comments.notePublisher(FEED_Q, true);
      const show = { key: FEED_Q, feedUrl: FEED_Q, title: 'Quiet', author: '', image: '', description: '', link: '', podcastGuid: GUID, commentsOff: true as const };
      const saved = { id: `${FEED_Q}\u0001ep-1`, showKey: FEED_Q, guid: 'ep-1', title: 'Kept', description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/q.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
      served.set(FEED_Q, feedXml(GUID, [{ guid: 'ep-1' }]));
      const card = episode('ep-1', { from: 'local', feedUrl: FEED_Q, showGuid: GUID, title: 'Kept', saved: { episode: saved, show } });
      const { openNostrShow } = await import('../src/ui/actions.ts');
      await openNostrShow(card);
      await settle(200);
      expect(app.router.dialogs).toHaveLength(0);
      expect(app.toasts.map((t) => t.text)).toContain('The podcaster turned comments off for that show');
      await toHome();
      nostrHome.everyone = [card];
      await settle();
      expect(nostrHome.shownEveryone).toEqual([]);
    });

    describe.each([['with', true], ['without', false]] as const)('%s its own podcast:guid', (variant, withGuid) => {
      /** The guid the feed says, if this run's feeds have one (without: Home matched the note's guid to it). */
      const feedGuid = (guid: string) => (withGuid ? guid : undefined);

      it('a saved library card: the show page’s own read of the feed finds the episode’s no', async () => {
        await toHome();
        const FEED_S = `https://saved-${variant}.example.com/feed`, GUID = `dddddddd-4444-5444-8444-${withGuid ? '1' : '2'}44444444444`;
        const show = { key: FEED_S, feedUrl: FEED_S, title: 'Saved', author: '', image: '', description: '', link: '', ...(withGuid ? { podcastGuid: GUID } : {}) };
        const saved = { id: `${FEED_S}\u0001ep-1`, showKey: FEED_S, guid: 'ep-1', title: 'Kept', description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/k.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
        served.set(FEED_S, feedXml(feedGuid(GUID), [{ guid: 'ep-1', off: true }]));
        const card = episode('ep-1', { from: 'local', feedUrl: FEED_S, showGuid: GUID, title: 'Kept', saved: { episode: saved, show } });
        nostrHome.everyone = [card];
        await settle();
        document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-1"]')!.click();
        await settle(300);
        expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: FEED_S });
        expect(nostrHome.shownEveryone).toEqual([]);
        await readAgainAndResend(FEED_S, feedGuid(GUID), card);
      });

      it('gone elsewhere while the feed was being read', async () => {
        await toHome();
        const FEED_N = `https://away-${variant}.example.com/feed`, GUID = `eeeeeeee-5555-5555-8555-${withGuid ? '1' : '2'}55555555555`;
        served.set(FEED_N, feedXml(feedGuid(GUID), [{ guid: 'ep-1', off: true }]));
        let release!: () => void;
        gate = new Promise((r) => { release = r; });
        // A library card (a Podcast Index card would mark its show listed, which gives it a guid).
        const card = episode('ep-1', { from: 'local', feedUrl: FEED_N, showGuid: GUID });
        nostrHome.everyone = [card];
        await settle();
        document.querySelector<HTMLElement>('[data-key="home-nostr-guid:ep-1"]')!.click();
        await settle(50);
        app.router.openTab({ name: 'search' }); // before the feed answers
        await settle(50);
        release();
        gate = Promise.resolve();
        await settle(200);
        expect(app.router.dialogs).toHaveLength(0);
        await toHome();
        await readAgainAndResend(FEED_N, feedGuid(GUID), card);
      });

      it('the whole show says no, and the episode isn’t in the feed', async () => {
        await toHome();
        const FEED_W = `https://showwide-${variant}.example.com/feed`, GUID = `ffffffff-6666-5666-8666-${withGuid ? '1' : '2'}66666666666`;
        served.set(FEED_W, feedXml(feedGuid(GUID), [{ guid: 'other' }], true));
        const card = episode('ep-1', { from: 'note', title: '', feedUrl: FEED_W, showGuid: GUID, note: { who: { pubkey: 'b'.repeat(64), author: { name: 'Someone', picture: '' } }, text: 'Hello', at: 1 } });
        app.router.closeDialogsFrom(0);
        const { openNostrShow } = await import('../src/ui/actions.ts');
        await openNostrShow(card);
        await settle(200);
        expect(app.toasts.map((t) => t.text)).toContain('That episode isn’t in the show’s feed');
        await toHome();
        await readAgainAndResend(FEED_W, feedGuid(GUID), card);
      });
    });

    it('a card on a feed too big to read whole: it opens (not a no), and Details says comments can’t be checked, asking nothing', async () => {
      await toHome();
      const FEED_O = 'https://oversized.example.com/feed', GUID = '33333333-9999-5999-8999-999999999999';
      const pad = 'x'.repeat(20_000);
      // The newest first; the channel's own no in a long tail the cut drops.
      const items = Array.from({ length: 260 }, (_, i) => `<item><title>T ${i}</title><guid>o-${i}</guid><description>${pad}</description><enclosure url="https://example.com/o${i}.mp3" type="audio/mpeg" length="1"/></item>`).join('');
      served.set(FEED_O, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Huge</title><podcast:guid>${GUID}</podcast:guid>${items}<itunes:summary>${'y'.repeat(150_000)}</itunes:summary><podcast:socialInteract protocol="disabled"/></channel></rss>`);
      const card = episode('o-0', { feedUrl: FEED_O, showGuid: GUID, title: 'T 0' });
      nostrHome.everyone = [card];
      await settle();
      document.querySelector<HTMLElement>('[data-key="home-nostr-guid:o-0"]')!.click();
      await settle(1500);
      expect(comments.feedUnchecked(FEED_O)).toBe(true);
      expect(comments.publisherSaysNo(FEED_O)).toBe(false); // not read: not taken as a no either
      const top = app.router.dialogs.at(-1)?.dialog;
      expect(top?.kind === 'episode' && top.episode.guid).toBe('o-0');
      expect(document.querySelector('[data-key="comments-status"]')?.getAttribute('data-status')).toBe('unchecked');
      expect(document.querySelector('[data-key="comments-status"]')?.textContent).toBe('Comments can’t be checked: this show’s feed is too large to read whole.');
      app.router.closeDialogsFrom(0);
      await settle();
    });

    it('CodeRabbit’s case: a no held only in Up next (its feed’s list no longer has the episode) counts, for that feed, matched as guids are (a UUID in any case); another feed’s allowed copy doesn’t lift it', async () => {
      await toHome();
      const { heldEpisodeOff } = await import('../src/ui/nostr-home.ts');
      const FEED_A = 'https://held-a.example.com/feed', FEED_B = 'https://held-b.example.com/feed', GUID = '55555555-bbbb-5bbb-8bbb-bbbbbbbbbbbb';
      const ITEM = 'C0FFEE00-1111-4111-8111-111111111111';
      served.set(FEED_A, feedXml(GUID, [{ guid: ITEM }]));
      served.set(FEED_B, feedXml(GUID, [{ guid: ITEM }]));
      await app.library.openShow(FEED_A);
      const queued = (await app.library.openShow(FEED_B)).episodes[0]!;
      app.library.addToQueue(queued);
      // B takes the audio away and says no: only Up next holds B's copy now.
      served.set(FEED_B, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Replay</title><podcast:guid>${GUID}</podcast:guid><item><title>T</title><guid>${ITEM}</guid><podcast:socialInteract protocol="disabled"/></item></channel></rss>`);
      await app.library.openShow(FEED_B);
      expect(app.library.episodes[FEED_B]).toEqual([]);
      expect(app.library.queue.find((e) => e.id === queued.id)?.commentsOff).toBe(true);
      expect(heldEpisodeOff(FEED_B, ITEM.toLowerCase())).toBe(true);
      expect(heldEpisodeOff(FEED_A, ITEM.toLowerCase())).toBe(false);
      // A card about it, named from A's allowed copy: B is a feed of the same show, so it says no.
      nostrHome.everyone = [episode(ITEM.toLowerCase(), { from: 'local', feedUrl: FEED_A, showGuid: GUID })];
      await settle();
      expect(nostrHome.shownEveryone).toEqual([]);
      app.library.removeFromQueue(queued.id);
      await settle();
    });

    it('CodeRabbit’s case: a show opened lately whose feed has no episode it can play is still known (its kept list is empty), to name notes by', async () => {
      const { libraryShows } = await import('../src/ui/nostr-home.ts');
      const FEED_E = 'https://empty-list.example.com/feed', GUID = '66666666-cccc-5ccc-8ccc-cccccccccccc';
      served.set(FEED_E, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Trailer soon</title><podcast:guid>${GUID}</podcast:guid><item><title>No audio yet</title><guid>t-1</guid></item></channel></rss>`);
      const parsed = await app.library.openShow(FEED_E);
      expect(parsed.episodes).toEqual([]);
      expect(app.library.episodes[FEED_E]).toEqual([]);
      expect(libraryShows().find((s) => s.show.key === FEED_E)).toMatchObject({ guid: GUID, episodes: [] });
    });

    it('Up next: an episode queued before its item said no (its audio taken away since) asks nothing, whatever copy is played', async () => {
      const FEED_U = 'https://upnext.example.com/feed', GUID = '44444444-aaaa-5aaa-8aaa-aaaaaaaaaaaa';
      served.set(FEED_U, feedXml(GUID, [{ guid: 'u-1' }]));
      comments.markListed(FEED_U, 'podcastindex');
      const first = await app.library.openShow(FEED_U);
      const queued = first.episodes[0]!;
      app.library.addToQueue(queued);
      expect(comments.mayQueryComments(FEED_U, GUID, 'u-1')).toBe(true);
      // The publisher takes the audio away and says no to comments on it: no longer an episode.
      served.set(FEED_U, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Replay</title><podcast:guid>${GUID}</podcast:guid><item><title>T u-1</title><guid>u-1</guid><podcast:socialInteract protocol="disabled"/></item></channel></rss>`);
      const again = await app.library.openShow(FEED_U);
      expect(again.episodes).toEqual([]);
      expect(again.deniedItems).toEqual(['u-1']);
      // The one gate knows (Home keeps it for good), and Up next's copy says so, saved.
      expect(comments.mayQueryComments(FEED_U, GUID, 'u-1')).toBe(false);
      expect(app.library.queue.find((e) => e.id === queued.id)?.commentsOff).toBe(true);
      // Played from Up next (Now playing asks with the library's copy), or the copy from before it said no.
      for (const copy of [app.library.latest(queued), queued]) expect(comments.open(copy, app.library.show(FEED_U)).state.status).toBe('publisher-off');
      // Details on it, from Up next.
      app.router.openDialog({ kind: 'episode', episode: queued, show: app.library.show(FEED_U) });
      await settle(150);
      expect(document.querySelector('[data-key="comments-status"]')?.getAttribute('data-status')).toBe('publisher-off');
      app.router.closeDialogsFrom(0);
      app.library.removeFromQueue(queued.id);
      await settle();
    });

    it('a feed past the server’s size limit (413, a 21 MB archive): too big to read, so unchecked; an episode kept from before asks nothing', async () => {
      const FEED_X = 'https://archive.example.com/feed', GUID = '55555555-bbbb-5bbb-8bbb-bbbbbbbbbbbb';
      served.set(FEED_X, feedXml(GUID, [{ guid: 'x-1' }]));
      comments.markListed(FEED_X, 'podcastindex');
      const before = await app.library.openShow(FEED_X);
      const kept = before.episodes[0]!;
      expect(comments.mayQueryComments(FEED_X, GUID, 'x-1')).toBe(true);
      served.delete(FEED_X);
      tooBig.add(FEED_X); // it has grown past the limit
      const { FeedTooBig } = await import('../src/lib/feed/parse.ts');
      await expect(app.library.openShow(FEED_X)).rejects.toBeInstanceOf(FeedTooBig);
      expect(comments.feedUnchecked(FEED_X)).toBe(true);
      expect(comments.open(app.library.latest(kept), app.library.show(FEED_X)).state.status).toBe('unchecked');
      tooBig.delete(FEED_X);
    });

    it('a feed too big to read even in part (live items only): marked unchecked before the error', async () => {
      const FEED_L = 'https://liveonly.example.com/feed';
      served.set(FEED_L, `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Live</title><description>${'z'.repeat(5_100_000)}</description><podcast:liveItem status="live"><guid>l</guid></podcast:liveItem></channel></rss>`);
      await expect(app.library.openShow(FEED_L)).rejects.toThrow('That feed is too big');
      expect(comments.feedUnchecked(FEED_L)).toBe(true);
    });

    it('a no on an episode past the ones the TV keeps (a 301-episode feed, the no on the 301st): kept all the same', async () => {
      await toHome();
      const FEED_L = 'https://long.example.com/feed', GUID = '22222222-8888-5888-8888-888888888888';
      served.set(FEED_L, feedXml(GUID, Array.from({ length: 301 }, (_, i) => ({ guid: `l-${i}`, off: i === 300 }))));
      const card = episode('l-300', { from: 'note', title: '', feedUrl: FEED_L, showGuid: GUID, note: { who: { pubkey: 'b'.repeat(64), author: { name: 'Someone', picture: '' } }, text: 'Hello', at: 1 } });
      nostrHome.everyone = [card];
      await settle();
      expect(nostrHome.shownEveryone).toHaveLength(1);
      app.router.closeDialogsFrom(0);
      const { openNostrShow } = await import('../src/ui/actions.ts');
      await openNostrShow(card);
      await settle(200);
      expect(app.library.episodes[FEED_L]!.some((x) => x.guid === 'l-300')).toBe(false); // not kept
      await toHome();
      nostrHome.everyone = [{ ...card }];
      await settle();
      expect(nostrHome.shownEveryone).toEqual([]);
    });
  });

  it('the episode opened from a full card closes too: comments switched off, or (from the friends row) signed out', async () => {
    await toHome();
    const show = { key: FEED, feedUrl: FEED, title: 'The Show', author: '', image: '', description: '', link: '' };
    const saved = { id: `${FEED}\u0001kept`, showKey: FEED, guid: 'kept', title: 'Kept one', description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/k.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
    const card = episode('kept', { from: 'local', title: 'Kept one', saved: { episode: saved, show } });
    nostrHome.everyone = [card];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:kept"]')!.click();
    await settle(200);
    const top = app.router.dialogs.at(-1)?.dialog;
    expect(top?.kind === 'episode' && top.nostr?.episode.key).toBe(card.key);
    comments.setEnabled(false);
    await settle(200);
    expect(app.router.dialogs).toHaveLength(0);
    comments.setEnabled(true);
    await toHome();
    app.nostr.adopt({ getPublicKey: async () => ME, signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: ME });
    app.nostrChanged();
    await settle();
    nostrHome.friends = [card];
    nostrHome.friendsOf = ME;
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-follows-guid:kept"]')!.click();
    await settle(200);
    const fromFriends = app.router.dialogs.at(-1)?.dialog;
    expect(fromFriends?.kind === 'episode' && fromFriends.nostr?.account).toBe(ME);
    app.unpairNostr();
    await settle(200);
    expect(app.router.dialogs.some((d) => d.dialog.kind === 'episode')).toBe(false);
    // Opened any other way (a show page, Now Playing), an episode is never held so.
    await toHome();
    app.router.openDialog({ kind: 'episode', episode: saved, show });
    await settle();
    comments.setEnabled(false);
    await settle(200);
    expect(app.router.dialogs.at(-1)?.dialog.kind).toBe('episode');
    comments.setEnabled(true);
    app.router.closeDialogsFrom(0);
    await settle();
  });

  it('a card the library named opens its saved episode, even one the feed no longer has', async () => {
    await toHome();
    const show = { key: FEED, feedUrl: FEED, title: 'The Show', author: '', image: '', description: '', link: '' };
    const saved = { id: `${FEED}\u0001gone`, showKey: FEED, guid: 'gone', title: 'Dropped from the feed', description: '', pubDate: 0, duration: 0, enclosure: { url: 'https://example.com/g.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };
    nostrHome.everyone = [episode('gone', { from: 'local', title: 'Dropped from the feed', saved: { episode: saved, show } })];
    await settle();
    document.querySelector<HTMLElement>('[data-key="home-nostr-guid:gone"]')!.click();
    await settle(200);
    expect(app.router.current.screen).toMatchObject({ name: 'show', feedUrl: FEED });
    const top = app.router.dialogs.at(-1)?.dialog;
    expect(top?.kind === 'episode' && top.episode.title).toBe('Dropped from the feed');
  });
});
