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
