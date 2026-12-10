/**
 * Remote-control focus: from the focused element, which one does an arrow key go to?
 * Candidates must lie in that direction. Up and Down prefer what is lined up with the current
 * element (overlapping across the direction of travel) over what is off to one side; then the
 * nearest wins. Left and Right only go to what is lined up: at the end of a row they do nothing,
 * rather than jump to some other row (or up to the tab bar).
 */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type Direction = 'up' | 'down' | 'left' | 'right';

export const DIRECTION_KEYS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

const centre = (r: Rect) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

/** Index of the best candidate, or -1 if nothing lies that way. */
export function pickNext(from: Rect, candidates: Rect[], dir: Direction): number {
  const c0 = centre(from);
  const horizontal = dir === 'left' || dir === 'right';
  let best = -1, bestScore = Infinity;
  candidates.forEach((r, i) => {
    const c = centre(r);
    // Must be beyond us: its centre past our centre, and not mostly behind our leading edge.
    const ahead = dir === 'right' ? c.x > c0.x && r.right > from.right - 1
      : dir === 'left' ? c.x < c0.x && r.left < from.left + 1
      : dir === 'down' ? c.y > c0.y && r.bottom > from.bottom - 1
      : c.y < c0.y && r.top < from.top + 1;
    if (!ahead) return;
    const gap = Math.max(0, dir === 'right' ? r.left - from.right : dir === 'left' ? from.left - r.right : dir === 'down' ? r.top - from.bottom : from.top - r.bottom);
    const overlap = horizontal ? Math.min(r.bottom, from.bottom) - Math.max(r.top, from.top) : Math.min(r.right, from.right) - Math.max(r.left, from.left);
    if (horizontal && overlap <= 0) return;
    const offAxis = overlap > 0 ? 0 : -overlap;
    // Lined-up candidates first; among them, nearest; then closest centre across the axis.
    const across = horizontal ? Math.abs(c.y - c0.y) : Math.abs(c.x - c0.x);
    // Just beside (under the gap between two tiles) counts as lined up.
    const near = offAxis <= Math.min(r.right - r.left, from.right - from.left) * 0.25;
    const score = (overlap > 0 || near ? 0 : 1e6) + gap + offAxis * 2 + across * 0.01;
    if (score < bestScore) { bestScore = score; best = i; }
  });
  return best;
}
