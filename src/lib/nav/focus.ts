/**
 * Moves real DOM focus with the arrow keys, inside the top focus scope (the newest element
 * with data-focus-scope: an open dialog, else the page). Focusable things are elements with
 * data-focusable (buttons, almost always, so OK/Enter "clicks" them natively). An element can
 * take arrows for itself (a seek bar) by calling preventDefault in its own keydown handler.
 */
import { tick } from 'svelte';
import { DIRECTION_KEYS, pickNext, type Rect } from './spatial.ts';

export function topScope(root: ParentNode = document): HTMLElement {
  const scopes = root.querySelectorAll<HTMLElement>('[data-focus-scope]');
  return scopes[scopes.length - 1] ?? document.body;
}

export function focusables(scope: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-focusable]')).filter((el) => {
    if ((el as HTMLButtonElement).disabled || el.closest('[inert]')) return false;
    // Inside a nested, newer scope? Not ours.
    const own = el.closest('[data-focus-scope]');
    if (own && own !== scope && scope.contains(own)) return false;
    return el.getClientRects().length > 0;
  });
}

/** The nearest ancestor that scrolls along this axis, if any. */
function scroller(el: HTMLElement, axis: 'x' | 'y'): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const style = getComputedStyle(p);
    const o = axis === 'y' ? style.overflowY : style.overflowX;
    const more = axis === 'y' ? p.scrollHeight > p.clientHeight : p.scrollWidth > p.clientWidth;
    if ((o === 'auto' || o === 'scroll') && more) return p;
  }
  return null;
}

/**
 * Bring a focused element into view, the TV way. Vertically it goes to the middle of the screen,
 * so what comes next (the next card, the next row) shows too; the first and last things in a
 * scrolling area take it to its very top or end instead, so a heading above or text below
 * (Settings' About) is never left out of sight. Anything that fits on the first screenful keeps
 * the area at its top too, and so does the menu: a page heading is never left half scrolled away.
 * Sideways (a shelf), just enough to show it.
 */
function reveal(el: HTMLElement): void {
  const rect = el.getBoundingClientRect();
  const v = scroller(el, 'y');
  if (v) {
    const box = v.getBoundingClientRect();
    const others = Array.from(v.querySelectorAll<HTMLElement>('[data-focusable]')).filter((e) => e !== el && e.getClientRects().length > 0);
    const above = others.some((e) => e.getBoundingClientRect().bottom <= rect.top + 1);
    const below = others.some((e) => e.getBoundingClientRect().top >= rect.bottom - 1);
    const fitsAtTop = rect.bottom - box.top + v.scrollTop <= v.clientHeight * 0.7;
    const top = !above || fitsAtTop ? 0
      : !below ? v.scrollHeight
      : v.scrollTop + (rect.top + rect.bottom) / 2 - (box.top + v.clientHeight / 2);
    v.scrollTo({ top, behavior: 'smooth' });
  }
  if (!v && el.closest('header')) el.closest('[data-focus-scope]')?.querySelector('main')?.scrollTo({ top: 0, behavior: 'smooth' });
  const h = scroller(el, 'x');
  if (h) {
    const box = h.getBoundingClientRect();
    const pad = rect.width * 0.25;
    if (rect.left < box.left + pad) h.scrollBy({ left: rect.left - box.left - pad, behavior: 'smooth' });
    else if (rect.right > box.right - pad) h.scrollBy({ left: rect.right - box.right + pad, behavior: 'smooth' });
  }
}

export function focusEl(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  el.focus({ preventScroll: true });
  reveal(el);
  return document.activeElement === el;
}

/** Focus the scope's data-autofocus element, else the one with this key, else the first. */
export function focusInitial(scope = topScope(), key?: string | null): void {
  const list = focusables(scope);
  const byKey = key ? list.find((el) => el.dataset.key === key) : undefined;
  focusEl(byKey ?? list.find((el) => el.hasAttribute('data-autofocus')) ?? list[0]);
}

/**
 * Focus the first meaningful item of a screen that was just opened: its data-autofocus element,
 * else its first focusable. 'wait' while the screen is still loading what it will show
 * (it marks itself aria-busy="true"); 'none' if there is nothing to focus.
 */
export function focusContent(container: HTMLElement): 'done' | 'wait' | 'none' {
  if (container.querySelector('[aria-busy="true"]')) return 'wait';
  const list = focusables(container);
  const el = list.find((e) => e.hasAttribute('data-autofocus')) ?? list[0];
  if (!el) return 'none';
  return focusEl(el) ? 'done' : 'none';
}

/** Handle an arrow key. Returns true if it moved (or placed) focus. */
export function moveFocus(key: string): boolean {
  const dir = DIRECTION_KEYS[key];
  if (!dir) return false;
  const scope = topScope();
  const list = focusables(scope);
  const current = document.activeElement as HTMLElement | null;
  if (!current || !list.includes(current)) {
    focusInitial(scope);
    return true;
  }
  const others = list.filter((el) => el !== current);
  const bar = current.closest('footer');
  if (dir === 'left' || dir === 'right') {
    // Along the player bar, only its own buttons: never a tile half behind it. At its ends, stay.
    const along = bar ? others.filter((el) => bar.contains(el)) : others;
    const i = pickNext(current.getBoundingClientRect(), along.map((el) => el.getBoundingClientRect()), dir);
    return i >= 0 ? focusEl(along[i]) : !!bar;
  }
  // Up and Down compare places in the page, not on the screen: the menu is above all of the page
  // and the mini player below it, however far it is scrolled or still gliding (a held button).
  const main = scope.querySelector('main');
  const fromPlayer = !!current.closest('footer');
  const place = (el: HTMLElement): Rect => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const down = fromPlayer || !main ? 0 : main.contains(el) ? main.scrollTop : el.closest('footer') ? 1e5 : 0;
    return { left, right, top: top + down, bottom: bottom + down };
  };
  const from = place(current);
  // They go from row to row. A data-focus-row (a shelf, an episode's buttons) counts as one wide
  // target, so a short row is never jumped over because nothing in it happens to line up.
  const rowOf = (el: HTMLElement) => el.closest<HTMLElement>('[data-focus-row]');
  const own = rowOf(current);
  const targets = [...new Set(others.filter((el) => !own || rowOf(el) !== own).map((el) => rowOf(el) ?? el))];
  // Down from the page: the page's own rows first (a last row that doesn't line up included), the
  // player bar only once there are none left.
  const onPage = dir === 'down' && !fromPlayer ? targets.filter((el) => !el.closest('footer')) : [];
  const pageNext = onPage.length ? onPage[pickNext(from, onPage.map(place), dir)] : undefined;
  const target = pageNext ?? targets[pickNext(from, targets.map(place), dir)];
  if (!target) {
    // Up from the menu: round to the mini player, which a long page would otherwise keep far away.
    const player = dir === 'up' && current.closest('header') ? others.find((el) => el.closest('footer')) : undefined;
    return !!player && focusEl(player);
  }
  if (list.includes(target)) return focusEl(target);
  // Into a row: the item nearest to straight up or down.
  const x = (from.left + from.right) / 2;
  const away = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return Math.max(r.left - x, x - r.right, 0); };
  return focusEl(others.filter((el) => rowOf(el) === target).reduce((a, b) => (away(b) < away(a) ? b : a)));
}

/** After "Show more": focus the first of the rows that were added (the button has moved, or gone). */
export async function focusAdded(list: HTMLElement, from: number): Promise<void> {
  await tick();
  focusEl(list.children[Math.min(from, list.children.length - 1)]?.querySelector<HTMLElement>('[data-focusable]'));
}

/**
 * Call before a change that may remove `row` (a list item) with the focus in it; call the
 * result after. If the row went, the focus moves to the same button of the row that took its
 * place, rather than being lost (the next arrow would then start again from the menu).
 */
export function focusNeighbour(row: HTMLElement, button: string): () => Promise<void> {
  const list = row.parentElement;
  const index = list ? Array.from(list.children).indexOf(row) : -1;
  return async () => {
    await tick();
    if (row.isConnected || !list) return;
    const next = list.isConnected ? list.children[Math.min(index, list.children.length - 1)] : undefined;
    const target = next?.querySelector<HTMLElement>(`[data-key^="${button}"]`) ?? next?.querySelector<HTMLElement>('[data-focusable]');
    if (target) focusEl(target); else focusInitial(topScope());
  };
}
