// The skip buttons: back 30 s, forward 10 s, each one round symbol with its number inside,
// drawn from the same constants the player, the remote and the transcript skip by.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../src/lib/types.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { app } = await import('../src/lib/app.svelte.ts');
const { SKIP_BACK, SKIP_FORWARD } = await import('../src/lib/player/player.svelte.ts');
const SkipIcon = (await import('../src/ui/parts/SkipIcon.svelte')).default;
const MiniPlayer = (await import('../src/ui/parts/MiniPlayer.svelte')).default;
const NowPlaying = (await import('../src/ui/screens/NowPlaying.svelte')).default;

const episode = { id: 'e', showKey: 'https://example.com/feed', guid: 'e', title: 'One', description: '', pubDate: 0, duration: 600, enclosure: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false } as Episode;
const byKey = (k: string) => document.querySelector<HTMLButtonElement>(`[data-key="${k}"]`)!;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
  document.body.innerHTML = '';
  app.player.episode = episode;
  app.player.position = 300;
  app.player.duration = 600;
});
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  app.player.episode = null;
  vi.restoreAllMocks();
});

describe('skip amounts', () => {
  it('back 30 s, forward 10 s', () => {
    expect(SKIP_BACK).toBe(30);
    expect(SKIP_FORWARD).toBe(10);
  });

  it('the remote’s Rewind and Fast-forward keys skip by them', () => {
    const skip = vi.spyOn(app.player, 'skip').mockReturnValue();
    app.player.handleMediaKey('MediaRewind');
    app.player.handleMediaKey('MediaFastForward');
    expect(skip.mock.calls).toEqual([[-30], [10]]);
  });
});

describe('SkipIcon', () => {
  const draw = (dir: 'back' | 'forward', seconds: number) => {
    component = mount(SkipIcon, { target: document.body, props: { dir, seconds } });
    flushSync();
    return document.querySelector('svg.skip')!;
  };

  it('is one round symbol with the number inside, hidden from screen readers', () => {
    const svg = draw('back', 30);
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.querySelectorAll('text')).toHaveLength(1);
    expect(svg.querySelector('text')!.textContent).toBe('30');
    expect(svg.querySelector('text')!.getAttribute('text-anchor')).toBe('middle');
    // An open ring: an arc, not a closed circle.
    expect(svg.querySelector('path')!.getAttribute('d')).toMatch(/A17 17 0 1 0/);
  });

  it('back turns anticlockwise (not mirrored); forward is its mirror image, the number not mirrored', () => {
    expect(draw('back', 30).querySelector('g')!.getAttribute('transform')).toBeNull();
    document.body.innerHTML = '';
    const fwd = draw('forward', 10);
    expect(fwd.querySelector('g')!.getAttribute('transform')).toBe('matrix(-1 0 0 1 48 0)');
    expect(fwd.querySelector('g text')).toBeNull();
    expect(fwd.querySelector('text')!.textContent).toBe('10');
  });
});

describe.each([
  ['MiniPlayer', () => MiniPlayer, 'mini'],
  ['Now playing', () => NowPlaying, 'np'],
] as const)('%s', (_name, screen, prefix) => {
  beforeEach(() => {
    component = mount(screen(), { target: document.body });
    flushSync();
  });

  it('labels each button with its amount and shows only the symbol, with the same number', () => {
    for (const [k, label, seconds] of [[`${prefix}-back`, 'Back 30 seconds', '30'], [`${prefix}-fwd`, 'Forward 10 seconds', '10']] as const) {
      const button = byKey(k);
      expect(button.getAttribute('aria-label')).toBe(label);
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(button.querySelector('svg.skip text')!.textContent).toBe(seconds);
      // No number beside the symbol.
      expect(button.textContent!.trim()).toBe(seconds);
    }
    expect(byKey(`${prefix}-back`).querySelector('svg')!.dataset.dir).toBe('back');
    expect(byKey(`${prefix}-fwd`).querySelector('svg')!.dataset.dir).toBe('forward');
  });

  it('the digits are at least 24 px at 1080p (the app’s minimum; 1rem is 1% of the width)', () => {
    for (const k of [`${prefix}-back`, `${prefix}-fwd`]) {
      const svg = byKey(k).querySelector<SVGSVGElement>('svg.skip')!;
      const rem = /^([\d.]+)rem$/.exec(svg.style.width)?.[1];
      expect(rem).toBeDefined();
      const viewBox = Number(svg.getAttribute('viewBox')!.split(' ')[2]);
      const digits = (Number(rem) * 19.2 * Number(svg.querySelector('text')!.getAttribute('font-size'))) / viewBox;
      expect(digits).toBeGreaterThanOrEqual(24);
    }
  });

  it('OK on each skips by its amount', () => {
    const skip = vi.spyOn(app.player, 'skip').mockReturnValue();
    byKey(`${prefix}-back`).click();
    byKey(`${prefix}-fwd`).click();
    expect(skip.mock.calls).toEqual([[-30], [10]]);
  });
});

describe('Now playing’s progress bar', () => {
  it('Left and Right skip back 30 and forward 10, and the hint says so', () => {
    component = mount(NowPlaying, { target: document.body });
    flushSync();
    const skip = vi.spyOn(app.player, 'skip').mockReturnValue();
    const scrub = byKey('np-scrub');
    scrub.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    scrub.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(skip.mock.calls).toEqual([[-30], [10]]);
    expect(scrub.getAttribute('aria-label')).toBe('Position: left goes back 30 seconds, right forward 10');
    expect(scrub.textContent).toContain('◀ 30 s · OK play/pause · 10 s ▶');
  });
});
