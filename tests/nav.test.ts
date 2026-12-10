import { describe, expect, it } from 'vitest';
import { moveFocus } from '../src/lib/nav/focus.ts';
import { pickNext, type Rect } from '../src/lib/nav/spatial.ts';

const box = (left: number, top: number, w = 10, h = 10): Rect => ({ left, top, right: left + w, bottom: top + h });

describe('spatial focus', () => {
  // A row of three tiles, and a wide button under the middle one.
  const row = [box(0, 0), box(20, 0), box(40, 0)];
  const below = box(15, 30, 30, 10);
  const all = [...row, below];

  it('moves along a row', () => {
    expect(pickNext(row[0]!, all, 'right')).toBe(1);
    expect(pickNext(row[1]!, all, 'left')).toBe(0);
    expect(pickNext(row[2]!, all, 'right')).toBe(-1);
  });

  it('prefers what is lined up over what is nearer but off to the side', () => {
    expect(pickNext(row[0]!, all, 'down')).toBe(3);
    expect(pickNext(below, all, 'up')).toBe(1);
  });

  it('goes down to the nearest row, closest column', () => {
    const grid = [box(0, 0), box(20, 0), box(0, 20), box(20, 20), box(0, 40)];
    expect(pickNext(grid[1]!, grid, 'down')).toBe(3);
    expect(pickNext(grid[3]!, grid, 'down')).toBe(4);
    expect(pickNext(grid[4]!, grid, 'up')).toBe(2);
  });

  it('Left and Right stay on their row: nothing at the end of it', () => {
    // A row of buttons, and a tab further right but higher up (an episode row under the tab bar).
    const buttons = [box(0, 100), box(20, 100), box(40, 100)];
    const tab = box(80, 0);
    const list = [...buttons, tab];
    expect(pickNext(buttons[1]!, list, 'right')).toBe(2);
    expect(pickNext(buttons[2]!, list, 'right')).toBe(-1);
    expect(pickNext(tab, list, 'left')).toBe(-1);
    // Up and Down may still go off to the side when nothing is lined up.
    expect(pickNext(buttons[2]!, list, 'up')).toBe(3);
  });

  it('the gap between two tiles still counts as lined up', () => {
    // A narrow menu item above a gap; the row after next lines up exactly.
    const menu = box(104, 0, 12);
    expect(pickNext(menu, [box(0, 20, 103), box(117, 20, 103), box(60, 80, 100)], 'down')).toBeLessThan(2);
  });

  it('nothing that way: stays put', () => {
    expect(pickNext(box(0, 0), [box(0, 0)], 'up')).toBe(-1);
  });
});

function layOut(): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-r]')) {
    const [left, top, w, h] = el.dataset.r!.split(',').map(Number) as [number, number, number, number];
    const r = { left, top, right: left + w, bottom: top + h, width: w, height: h } as DOMRect;
    el.getBoundingClientRect = () => r;
    el.getClientRects = () => [r] as unknown as DOMRectList;
  }
}

describe('moving between rows', () => {
  it('a held Up reaches the menu while the page is still gliding to its top', () => {
    // The first row is still above the menu on the screen.
    document.body.innerHTML = `<div data-focus-scope><header><button data-focusable id="menu" data-r="0,20,100,40"></button></header>
      <main><button data-focusable id="one" data-r="0,-200,100,100"></button><button data-focusable id="two" data-r="0,100,100,100"></button></main>
      <footer><button data-focusable id="player" data-r="0,900,100,40"></button></footer></div>`;
    layOut();
    const main = document.querySelector('main')!;
    main.scrollTop = 300;
    main.scrollTo = () => undefined;
    document.getElementById('one')!.focus();
    const path = ['ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp'].map((k) => { moveFocus(k); return document.activeElement!.id; });
    expect(path).toEqual(['menu', 'one', 'two', 'player', 'two', 'one', 'menu', 'player']);
  });

  it('does not jump over a short row, and keeps to the nearest column', () => {
    document.body.innerHTML = `<div data-focus-scope>
      <button data-focusable id="play" data-r="900,100,100,40"></button>
      <div data-focus-row data-r="0,200,1000,100"><button data-focusable id="a" data-r="0,200,90,100"></button><button data-focusable id="b" data-r="100,200,90,100"></button></div>
      <div data-focus-row data-r="0,400,1000,100"><button data-focusable id="c" data-r="880,400,100,100"></button></div>
    </div>`;
    layOut();
    document.getElementById('play')!.focus();
    const path = ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp'].map((k) => { moveFocus(k); return document.activeElement!.id; });
    expect(path).toEqual(['b', 'c', 'b', 'play']);
  });
});
