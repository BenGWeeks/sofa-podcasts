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

export function focusEl(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  return document.activeElement === el;
}

/** Focus the scope's data-autofocus element, else the one with this key, else the first. */
export function focusInitial(scope = topScope(), key?: string | null): void {
  const list = focusables(scope);
  const byKey = key ? list.find((el) => el.dataset.key === key) : undefined;
  focusEl(byKey ?? list.find((el) => el.hasAttribute('data-autofocus')) ?? list[0]);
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
