/**
 * A dialog opened from Home's rows from Nostr (a note, or the episode a card names) stays only
 * while that card could still be shown: comments on, no publisher's no for its show, and (from
 * the friends row) the same account signed in. Call while the dialog is set up; it closes the
 * dialog when that stops being so, and its `allowed` says so at once (for hiding the words).
 */
import { app } from '../lib/app.svelte.ts';
import type { NostrFrom } from '../lib/nav/router.svelte.ts';
import { nostrHome } from './nostr-home.ts';

export function holdWhileShown(from: () => NostrFrom | undefined): { readonly allowed: boolean } {
  const allowed = $derived.by(() => { const f = from(); return !f || nostrHome.stillShown(f.episode, f.account); });
  let closing = false;
  $effect(() => { if (!allowed && !closing) { closing = true; app.router.closeDialog(); } });
  return { get allowed() { return allowed; } };
}
