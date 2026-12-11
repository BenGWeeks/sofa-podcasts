/**
 * A dialog opened from Home's rows from Nostr (a note, or the episode a card names) stays only
 * while that card could still be shown: comments on, no publisher's no for its show, and (from
 * the friends row) the same account signed in. Call while the dialog is set up; it closes the
 * dialog when that stops being so, and its `allowed` says so at once (for hiding the words).
 */
import { app } from '../lib/app.svelte.ts';
import type { Dialog, NostrFrom } from '../lib/nav/router.svelte.ts';
import { nostrHome } from './nostr-home.ts';

/**
 * `dialog`: this dialog, as the router holds it. It is closed by who it is, with any dialog
 * opened over it (a Boost or Share for that episode), never just whichever is on top.
 */
export function holdWhileShown(dialog: () => Dialog, from: () => NostrFrom | undefined): { readonly allowed: boolean } {
  const allowed = $derived.by(() => { const f = from(); return !f || nostrHome.stillShown(f.episode, f.account); });
  // While open, every refresh re-checks its show against the library (even if no relay sends it again).
  $effect(() => { const f = from(); if (f) return nostrHome.holdOpen(f.episode); });
  // Closed once only: until the browser has gone back the dialog is still in the router's list,
  // and the effect may run again (allowed flipping back and forth), which would go back twice.
  let closing = false;
  $effect(() => {
    if (allowed || closing) return;
    const at = app.router.dialogs.findIndex((d) => d.dialog === dialog());
    if (at >= 0) { closing = true; app.router.closeDialogsFrom(at); }
  });
  return { get allowed() { return allowed; } };
}
