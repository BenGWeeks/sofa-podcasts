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

const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 60, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); flushSync(); };
let component: Record<string, unknown>, options: PublishOptions;
let posted: () => void;

beforeEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  app.toasts = [];
  app.nostrPaired = app.nostrApproved = true;
  vi.spyOn(app.nostr, 'approve').mockReturnValue();
  vi.spyOn(app, 'nostrChanged').mockReturnValue();
  component = mount(ShareDialog, { target: document.body, props: { dialog: { kind: 'share', episode, show: undefined } } });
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

  it('shows every id the post carries, and leaves out a show id that is not one', () => {
    const guid = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
    const shown = (podcastGuid: string) => {
      const show = { key: episode.showKey, feedUrl: episode.showKey, title: 'S', author: '', image: '', description: '', link: '', podcastGuid };
      const dialog = mount(ShareDialog, { target: document.body, props: { dialog: { kind: 'share', episode, show } } });
      flushSync();
      const text = document.body.textContent!;
      void unmount(dialog);
      const tags = app.shareTemplate(episode, show).tags.filter(([name]) => name === 'i').map(([, id]) => id!.split(':').at(-1)!);
      for (const id of tags) expect(text).toContain(id);
      return { text, tags };
    };
    expect(shown(guid).tags).toEqual(['e', guid]);
    const odd = shown('https://paid.example/me?token=SECRET');
    expect(odd.tags).toEqual(['e']);
    expect(odd.text).not.toContain('SECRET');
  });
});
