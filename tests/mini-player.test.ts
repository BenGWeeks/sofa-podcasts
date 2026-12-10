// The bar along the bottom: the remote's media keys (SofaBaton U1 order and shapes), then
// "Now playing" with the remote's 0 key drawn on it.
import { readFileSync } from 'node:fs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../src/lib/types.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { app } = await import('../src/lib/app.svelte.ts');
const { moveFocus } = await import('../src/lib/nav/focus.ts');
const MiniPlayer = (await import('../src/ui/parts/MiniPlayer.svelte')).default;

const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 600, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
/** The shapes Sofa draws for the remote's keys (sofa-launcher RemoteIcon.svelte), as filled paths. */
const SHAPES = {
  rew: 'M12 4 2 12l10 8zM22 4 12 12l10 8z',
  ff: 'M2 4 12 12 2 20zM12 4 22 12 12 20z',
  play: 'M5 2 22 12 5 22z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  stop: 'M4 4h16v16H4z',
};
const byKey = (k: string) => document.querySelector<HTMLButtonElement>(`[data-key="${k}"]`)!;
const shape = (k: string) => byKey(k).querySelector('svg path')!.getAttribute('d');
const bar = () => [...document.querySelectorAll<HTMLElement>('footer.mini [data-focusable]')];
let component: Record<string, unknown> | undefined;

beforeEach(() => {
  // The page, with a button on it, and the bar below.
  document.body.innerHTML = '<div data-focus-scope id="scope"><header><button data-focusable data-key="tab-home">Home</button></header><main><button data-focusable data-key="page-first">First</button></main><div id="bar"></div></div>';
  app.player.episode = episode;
  app.player.position = 300;
  app.player.duration = 600;
  app.player.playing = false;
  component = mount(MiniPlayer, { target: document.getElementById('bar')! });
  flushSync();
});
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  app.player.episode = null;
  vi.restoreAllMocks();
});

describe('the bar along the bottom', () => {
  it('in the remote’s order: Rewind, Play/Pause, Fast forward, Stop, then Now playing; the artwork and title are not buttons', () => {
    expect(bar().map((b) => b.dataset.key)).toEqual(['mini-back', 'mini-play', 'mini-fwd', 'mini-stop', 'mini-open']);
    expect(bar().map((b) => b.getAttribute('aria-label'))).toEqual(['Back 30 seconds', 'Play', 'Forward 10 seconds', 'Stop', 'Now playing (0 on the remote)']);
    expect(document.querySelector('footer.mini .art')!.closest('button, [data-focusable]')).toBeNull();
    expect(document.querySelector('footer.mini .title')!.closest('button, [data-focusable]')).toBeNull();
  });

  it('Now playing shows the remote’s 0 key, drawn as a key cap, before its text', () => {
    const open = byKey('mini-open');
    const cap = open.querySelector('svg.key-cap')!;
    expect(cap.querySelector('rect')!.getAttribute('rx')).not.toBeNull();
    expect(cap.querySelector('text')!.textContent).toBe('0');
    expect(open.firstElementChild).toBe(cap);
    expect(open.textContent!.trim()).toBe('0Now playing');
  });

  it('draws the remote’s shapes: two triangles each way, a triangle or two bars, a square', () => {
    expect(shape('mini-back')).toBe(SHAPES.rew);
    expect(shape('mini-fwd')).toBe(SHAPES.ff);
    expect(shape('mini-stop')).toBe(SHAPES.stop);
    expect(shape('mini-play')).toBe(SHAPES.play);
    for (const k of ['mini-back', 'mini-fwd', 'mini-stop', 'mini-play']) {
      expect(byKey(k).querySelector('svg path')!.getAttribute('fill'), k).toBe('currentColor');
      expect(byKey(k).textContent!.trim(), k).toBe(''); // a symbol only, no number or word beside it
    }
  });

  it('Play/Pause shows what it will do', () => {
    app.player.playing = true;
    flushSync();
    expect(shape('mini-play')).toBe(SHAPES.pause);
    expect(byKey('mini-play').getAttribute('aria-label')).toBe('Pause');
  });

  it('Rewind goes back 30 s, Fast forward 10 s, Play/Pause toggles', () => {
    const skip = vi.spyOn(app.player, 'skip').mockReturnValue();
    const toggle = vi.spyOn(app.player, 'toggle').mockReturnValue();
    byKey('mini-back').click();
    byKey('mini-fwd').click();
    byKey('mini-play').click();
    expect(skip.mock.calls).toEqual([[-30], [10]]);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('Stop stops, as the remote’s Stop does; the bar goes and the focus goes to the page, not the menu', async () => {
    const stop = vi.spyOn(app.player, 'stop');
    for (const el of document.querySelectorAll<HTMLElement>('[data-focusable]')) el.getClientRects = () => [{}] as unknown as DOMRectList; // on screen
    byKey('mini-stop').focus();
    byKey('mini-stop').click();
    expect(stop).toHaveBeenCalledTimes(1);
    await tick();
    flushSync();
    await tick();
    expect(document.querySelector('footer.mini')).toBeNull();
    expect((document.activeElement as HTMLElement).dataset.key).toBe('page-first');
    // The same as the remote's key.
    app.player.episode = episode;
    flushSync();
    stop.mockClear();
    app.player.handleMediaKey('MediaStop');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('Now playing opens the player on OK', () => {
    const push = vi.spyOn(app.router, 'push').mockReturnValue();
    byKey('mini-open').click();
    expect(push).toHaveBeenCalledWith({ name: 'player' });
  });

  it('arrows: Left and Right run along the bar and stay put at its ends; Up leaves it for the page', () => {
    // Laid out as on the TV: the page above, the bar along the bottom.
    const boxes: Record<string, [number, number, number, number]> = {
      'tab-home': [80, 20, 160, 60], 'page-first': [80, 300, 400, 80],
      'mini-back': [1000, 960, 120, 90], 'mini-play': [1145, 960, 120, 90], 'mini-fwd': [1290, 960, 120, 90], 'mini-stop': [1435, 960, 120, 90], 'mini-open': [1580, 960, 260, 90],
    };
    for (const [k, [left, top, w, h]] of Object.entries(boxes)) {
      const r = { left, top, right: left + w, bottom: top + h, width: w, height: h } as DOMRect;
      byKey(k).getBoundingClientRect = () => r;
      byKey(k).getClientRects = () => [r] as unknown as DOMRectList;
    }
    const main = document.querySelector('main')!;
    main.scrollTo = () => undefined;
    byKey('mini-back').focus();
    const path = ['ArrowLeft', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowUp'].map((k) => { moveFocus(k); return (document.activeElement as HTMLElement).dataset.key; });
    expect(path).toEqual(['mini-back', 'mini-play', 'mini-fwd', 'mini-stop', 'mini-open', 'mini-open', 'page-first']);
  });

  it('every key is at least as big as before (the 3.64rem skip symbols), with the app’s focus fill', () => {
    const css = readFileSync('src/ui/parts/MiniPlayer.svelte', 'utf8');
    expect(css).toMatch(/\.media[^{]*\{[^}]*min-width: 6\.4rem[^}]*min-height: 4\.6rem/);
    for (const k of ['mini-back', 'mini-play', 'mini-fwd', 'mini-stop']) expect(byKey(k).classList.contains('btn'), k).toBe(true);
    expect(byKey('mini-open').classList.contains('btn')).toBe(true); // .btn:focus: the lime fill
    expect(css).toMatch(/\.open \{[^}]*min-height: 4\.6rem/);
  });
});
