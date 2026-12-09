import { describe, expect, it } from 'vitest';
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

  it('nothing that way: stays put', () => {
    expect(pickNext(box(0, 0), [box(0, 0)], 'up')).toBe(-1);
  });
});
