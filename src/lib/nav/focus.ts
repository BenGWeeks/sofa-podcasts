/**
 * Moves real DOM focus with the arrow keys, inside the top focus scope (the newest element
 * with data-focus-scope: an open dialog, else the page). Focusable things are elements with
 * data-focusable (buttons, almost always, so OK/Enter "clicks" them natively). An element can
 * take arrows for itself (a seek bar) by calling preventDefault in its own keydown handler.
 */
import { DIRECTION_KEYS, pickNext } from './spatial.ts';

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
 * (Settings' About) is never left out of sight. Sideways (a shelf), just enough to show it.
 */
function reveal(el: HTMLElement): void {
  const rect = el.getBoundingClientRect();
  const v = scroller(el, 'y');
  if (v) {
    const box = v.getBoundingClientRect();
    const others = Array.from(v.querySelectorAll<HTMLElement>('[data-focusable]')).filter((e) => e !== el && e.getClientRects().length > 0);
    const above = others.some((e) => e.getBoundingClientRect().bottom <= rect.top + 1);
    const below = others.some((e) => e.getBoundingClientRect().top >= rect.bottom - 1);
    const top = !above ? 0
      : !below ? v.scrollHeight
      : v.scrollTop + (rect.top + rect.bottom) / 2 - (box.top + v.clientHeight / 2);
    v.scrollTo({ top, behavior: 'smooth' });
  }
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
  const i = pickNext(current.getBoundingClientRect(), others.map((el) => el.getBoundingClientRect()), dir);
  return i >= 0 && focusEl(others[i]);
}
