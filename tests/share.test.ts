// Closing the Share dialog while the signer app is awaited. No signer, no relay: both are faked.
import { flushSync, mount, unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishOptions } from '../src/lib/nostr/index.ts';
import type { Episode } from '../src/lib/types.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { app } = await import('../src/lib/app.svelte.ts');
const { NostrCancelled } = await import('../src/lib/nostr/index.ts');
const ShareDialog = (await import('../src/ui/dialogs/ShareDialog.svelte')).default;
const { publicTitles } = await import('../src/lib/public-links.ts');

const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); flushSync(); };
let component: Record<string, unknown>, options: PublishOptions;
let posted: () => void;

beforeEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  app.toasts = [];
  // Paired (a pretend signer, never asked here) and allowed to post, as saved.
  app.nostr.adopt({ getPublicKey: async () => 'a'.repeat(64), signEvent: vi.fn() } as never, { clientSecret: 'c'.repeat(64), bunker: { pubkey: 'b'.repeat(64), relays: [], secret: null }, userPubkey: 'a'.repeat(64) });
  app.nostr.approve();
  app.nostrChanged();
  vi.spyOn(app.nostr, 'approve').mockReturnValue();
  vi.spyOn(app, 'nostrChanged').mockReturnValue();
  component = mount(ShareDialog, { target: document.body, props: { dialog: { kind: 'share', episode, show: undefined, pairing: app.pairing } } });
  flushSync();
});
const press = () => { document.querySelector<HTMLElement>('.btn.primary')!.click(); flushSync(); };

describe('closing Share', () => {
  it('while the signer is awaited gives up, and says it was not posted', async () => {
    vi.spyOn(app.nostr, 'publish').mockImplementation((_t, o) => new Promise((_r, reject) => { options = o!; o!.signal!.addEventListener('abort', () => reject(new NostrCancelled('Not posted'))); }));
    press();
    await unmount(component);
    await settle();
    expect(options.signal!.aborted).toBe(true);
    expect(app.toasts).toMatchObject([{ text: 'Not posted', tone: 'info' }]);
  });

  it('when the post was already on its way: no longer offers Back, and reports how it ended', async () => {
    vi.spyOn(app.nostr, 'publish').mockImplementation((_t, o) => new Promise((resolve) => { options = o!; posted = () => resolve({ event: {} as never, result: { ok: ['a', 'b'], failed: [] } }); }));
    press();
    expect(document.body.textContent).toContain('Press Back to give up');
    options.onSending!();
    flushSync();
    expect(document.body.textContent).toContain('Sending');
    expect(document.body.textContent).not.toContain('Back');
    await unmount(component);
    posted();
    await settle();
    expect(app.toasts).toMatchObject([{ text: 'Posted to 2 relays.', tone: 'ok' }]);
  });

  it('after it is done says nothing more', async () => {
    vi.spyOn(app.nostr, 'publish').mockResolvedValue({ event: {} as never, result: { ok: ['a'], failed: [] } });
    press();
    await settle();
    expect(document.body.textContent).toContain('Posted to 1 relay.');
    await unmount(component);
    expect(app.toasts).toHaveLength(0);
  });

  it('the post is plain text, shown whole: no link, no ids, no tags', () => {
    const show = { key: episode.showKey, feedUrl: episode.showKey, title: 'S', author: '', image: '', description: '', link: 'https://example.com/show', podcastGuid: '917393e3-1b1e-5cef-ace4-edaa54e1f810' };
    const ep = { ...episode, link: 'https://example.com/ep' };
    const template = app.shareTemplate(ep, show);
    expect(template.tags).toEqual([]);
    expect(template.content).toBe('Listening to a podcast episode'); // no titles in posts, for now
    document.body.innerHTML = '';
    const dialog = mount(ShareDialog, { target: document.body, props: { dialog: { kind: 'share', episode: ep, show, pairing: app.pairing } } });
    flushSync();
    expect([...document.querySelectorAll('.note')].map((n) => n.textContent)).toEqual([template.content]);
    expect(document.body.textContent).toContain('That is the whole post');
    void unmount(dialog);
  });
});

describe('what a post may say about a private feed', () => {
  const show = (feedUrl: string, extra = {}) => ({ key: feedUrl, feedUrl, title: 'The Show', author: '', image: '', description: '', link: '', ...extra });
  const ep = (showKey: string, extra = {}) => ({ ...episode, showKey, ...extra }) as Episode;

  it('no post names a show or an episode for now, whatever its titles: the reviewer’s member token in a moved show’s title included', () => {
    const plain = 'https://example.com/feed.xml';
    const leaky = ep(plain, { title: 'Interview for member sampleMember42' });
    for (const s of [show(plain), show(plain, { title: 'Show A', finalUrl: 'https://b.example.com/feed?token=sampleMember42' })]) {
      expect(app.shareTemplate(leaky, s)).toMatchObject({ content: 'Listening to a podcast episode', tags: [] });
      expect(app.boostTemplate(leaky, s, 100, '').content).toBe('Boosted a podcast episode with 100 sats');
    }
  });

  it('the address matcher (for titles on screen and later in posts) catches a bare host with a query', () => {
    const plain = 'https://example.com/feed.xml';
    for (const title of ['Join at members.example?token=sampleMember42', 'members.example.com?u=7', 'cdn.example.org#me', 'host.example.net:8443/x']) {
      expect(publicTitles(ep(plain, { title }), show(plain))).toBeUndefined();
    }
    expect(publicTitles(ep(plain, { title: 'Is it? Yes. A talk.' }), show(plain))).toEqual({ title: 'Is it? Yes. A talk.', by: 'The Show' });
  });

  it('titles only when no feed address has a login, a query or a token-like piece, and neither title quotes one', () => {
    const plain = 'https://example.com/feed.xml';
    expect(publicTitles(ep(plain), show(plain))).toEqual({ title: 'One', by: 'The Show' });
    for (const address of ['https://example.com/feed.xml?auth=x', 'https://me:pw@example.com/feed.xml', 'https://example.com/feeds/a8f3k2m9q7x1z4w6/rss', 'https://example.com/feed.xml#me']) {
      expect(publicTitles(ep(address), show(address))).toBeUndefined();
    }
    // A title that quotes the feed's address (the reviewer's private subscription in a show title).
    expect(publicTitles(ep(plain), show(plain, { title: `My feed ${plain}` }))).toBeUndefined();
  });

  it('any title with a web address in it: no titles at all (the reviewer’s case: a public feed whose title holds another private link)', () => {
    const plain = 'https://example.com/feed.xml';
    for (const title of ['Listen at https://private.example.net/listen/abc123token', 'Mirror: www.example.org/me', 'Ad-free at members.example.co.uk/u/77k']) {
      expect(publicTitles(ep(plain), show(plain, { title }))).toBeUndefined();
      expect(publicTitles(ep(plain, { title }), show(plain))).toBeUndefined();
    }
    // Ordinary titles with dots and slashes stay.
    expect(publicTitles(ep(plain, { title: 'Episode 2.5/10: Mr. Smith' }), show(plain, { title: 'Dr. Who Talk' }))).toEqual({ title: 'Episode 2.5/10: Mr. Smith', by: 'Dr. Who Talk' });
    const t = app.shareTemplate(ep(plain, { title: 'Bonus', link: 'https://example.com/ep?token=abc', guid: 'https://example.com/e/abc' }), show(plain, { title: 'Get it at https://private.example.net/me', finalUrl: 'https://cdn.example.com/feed.xml?token=abc' }));
    expect(t).toMatchObject({ content: 'Listening to a podcast episode', tags: [] });
  });

  it('Share follows the same rule, and shows all it posts: no titles, no feed address', () => {
    const secret = 'https://example.com/feed.xml?token=sub7f3k9q2';
    const t = app.shareTemplate(ep(secret, { title: `Ep for ${secret}` }), show(secret, { title: `Private ${secret}` }));
    expect(t.content).toBe('Listening to a podcast episode');
    expect(JSON.stringify(t)).not.toContain('sub7f3k9q2');
    const b = app.boostTemplate(ep(secret), show(secret), 2100, 'Great');
    expect(b.content).toBe('Boosted a podcast episode with 2,100 sats\n\n“Great”');
    expect(b.tags).toEqual([]);
  });
});
