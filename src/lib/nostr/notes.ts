/**
 * Kind 1 notes: sharing what you are listening to, and (optionally) a boost's message. Plain
 * text only: no link and no tags, so what is shown before posting is the whole post.
 */
import type { EventTemplate } from 'nostr-tools/pure';

export interface SharedItem {
  /** '' when the titles can't be posted (a private feed's): the post then names no episode. */
  title: string;
  by: string;
  /** Seconds into the episode. */
  position?: number;
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

const named = (item: SharedItem): string => (item.title ? `“${item.title}”${item.by ? ` from ${item.by}` : ''}` : 'a podcast episode');

export function shareNote(item: SharedItem, nowSeconds: number): EventTemplate {
  const at = item.position && item.position > 0 ? ` (at ${clock(item.position)})` : '';
  return { kind: 1, created_at: nowSeconds, tags: [], content: `Listening to ${named(item)}${at}` };
}

/** A boost's note: only the amount, the owner's message, and the titles if given (for now, never: see App.sharedItem). */
export function boostNote(titles: { title: string; by: string } | undefined, sats: number, message: string, nowSeconds: number): EventTemplate {
  const lines = [`Boosted ${named({ title: titles?.title ?? '', by: titles?.by ?? '' })} with ${sats.toLocaleString('en')} sats`];
  if (message.trim()) lines.push(`“${message.trim()}”`);
  return { kind: 1, created_at: nowSeconds, tags: [], content: lines.join('\n\n') };
}
