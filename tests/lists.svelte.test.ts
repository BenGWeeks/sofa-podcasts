// Rows that go away, and lists with repeats, as a remote meets them.
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KV } from '../src/lib/kv.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => KV }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { app } = await import('../src/lib/app.svelte.ts');
const { focusNeighbour } = await import('../src/lib/nav/focus.ts');
const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;
const Transcript = (await import('../src/ui/screens/Transcript.svelte')).default;
import type { Episode } from '../src/lib/types.ts';

const episode: Episode = { id: 'a', showKey: 's', guid: 'a', title: 'One', description: '', pubDate: 0, duration: 100, enclosure: { url: 'https://example.com/a.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false };

let component: Record<string, unknown> | undefined;
afterEach(() => { if (component) void unmount(component); component = undefined; document.body.innerHTML = ''; });
const show = (Component: typeof NowPlaying) => { component = mount(Component, { target: document.body }); flushSync(); };

describe('repeated times', () => {
  it('two chapters at the same moment do not break Now playing', () => {
    app.player.episode = episode;
    app.player.duration = 100;
    app.player.chapters = [0, 50, 50].map((startTime) => ({ startTime, title: 'x', toc: true }));
    expect(() => show(NowPlaying)).not.toThrow();
    expect(document.querySelectorAll('.bar b')).toHaveLength(2);
  });

  it('nor do two transcript lines', () => {
    app.player.cues = [1, 1, 1, 2, 2].map((start) => ({ start, end: start, text: 'line' }));
    app.player.transcript = 'ready';
    app.player.position = 1.5;
    expect(() => show(Transcript)).not.toThrow();
    app.player.position = 3;
    expect(() => flushSync()).not.toThrow();
  });
});

describe('Now playing after an error', () => {
  it('offers the next in Up next', () => {
    app.player.episode = episode;
    app.player.error = 'This episode could not be played.';
    app.library.queue = [{ ...episode, id: 'b' }];
    show(NowPlaying);
    expect(document.querySelector('[data-key="np-skip"]')).not.toBeNull();
  });
});

describe('a row that leaves its list', () => {
  const list = () => {
    document.body.innerHTML = `<div data-focus-scope><button data-focusable id="menu"></button><div id="list">${['a', 'b', 'c'].map((k) => `<div id="${k}"><button data-focusable data-key="play-${k}"></button><button data-focusable data-key="done-${k}"></button></div>`).join('')}</div></div>`;
    for (const b of document.querySelectorAll('button')) b.getClientRects = () => [{}] as unknown as DOMRectList;
  };
  it.each([['b', 'done-c'], ['c', 'done-b']])('hands the focus to its neighbour (%s)', async (id, expected) => {
    list();
    const row = document.getElementById(id)!;
    const settle = focusNeighbour(row, 'done-');
    row.remove();
    await settle();
    expect((document.activeElement as HTMLElement).dataset.key).toBe(expected);
  });
  it('leaves the focus alone if the row stays', async () => {
    list();
    document.getElementById('menu')!.focus();
    await focusNeighbour(document.getElementById('b')!, 'done-')();
    expect(document.activeElement!.id).toBe('menu');
  });
});

it('says once when a show’s feed stops answering, and the show is marked until it answers', async () => {
  await tick();
  const toast = vi.spyOn(app, 'toast');
  let up = false;
  const { Library } = await import('../src/lib/library/library.svelte.ts');
  const { memoryKV } = await import('../src/lib/kv.ts');
  const parsed = (key: string) => ({ show: { key, feedUrl: key, title: key, author: '', image: '', description: '', link: '' }, episodes: [] });
  app.library = new Library(memoryKV(), async (key) => { if (key === 'dead' && !up) throw new Error('down'); return parsed(key); });
  await app.library.subscribe(parsed('dead'));
  await app.library.subscribe(parsed('fine'));
  await app.refreshLibrary();
  await app.refreshLibrary();
  expect(toast).toHaveBeenCalledExactlyOnceWith('Couldn’t check dead for new episodes', 'error');
  expect(app.library.stale).toEqual({ dead: true });
  up = true;
  await app.refreshLibrary();
  expect(app.library.stale).toEqual({});
});
