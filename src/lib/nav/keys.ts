/**
 * Is a Ctrl, Alt or Meta key held? Then the key belongs to the browser or to Sofa, never to this
 * app. Above all Alt+Left: that is how the remote's Back arrives, and the browser goes back only
 * if no handler cancels it.
 */
export const withModifier = (e: KeyboardEvent): boolean => e.altKey || e.ctrlKey || e.metaKey;

/** An arrow on its own: the remote's arrows. */
export const isArrow = (e: KeyboardEvent): boolean => e.key.startsWith('Arrow') && !withModifier(e);

/** The browser is about to go back because of this key, unless it is cancelled. */
export const isBrowserBack = (e: KeyboardEvent): boolean => (e.key === 'ArrowLeft' && e.altKey && !e.ctrlKey && !e.metaKey) || e.key === 'BrowserBack';

/**
 * The remote's 0 key. The key it types decides: a 0. Only when the browser can't say what it
 * types does the physical key count (the top row's 0, or the number pad's): Shift+0 types ")" and
 * the number pad's 0 without Num Lock is Insert, and neither is a 0.
 */
export const isZeroKey = (e: KeyboardEvent): boolean =>
  !withModifier(e) && (e.key === '0' || ((!e.key || e.key === 'Unidentified') && (e.code === 'Digit0' || e.code === 'Numpad0')));

/** Somewhere typing goes: a 0 there is a 0, not a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return el.isContentEditable || !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}

/**
 * Should the 0 key open Now Playing? Only with an episode loaded, not while typing, not with a
 * dialog open (or the focus in one), and not on Now Playing itself.
 */
export function zeroOpensNowPlaying(e: KeyboardEvent, state: { episode: boolean; dialogs: number; screen: string }): boolean {
  if (!isZeroKey(e) || !state.episode || state.dialogs > 0 || state.screen === 'player') return false;
  if (isTypingTarget(e.target)) return false;
  return !(e.target as HTMLElement | null)?.closest?.('[role="dialog"], dialog');
}
