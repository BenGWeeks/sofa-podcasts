/**
 * Kind 1 notes: sharing what you are listening to, and (optionally) a boost's message.
 * Episodes are also tagged the NIP-73 way (external content ids: podcast:item:guid,
 * podcast:guid), so clients can group notes about the same episode or show.
 */
import type { EventTemplate } from 'nostr-tools/pure';

export interface SharedItem {
  title: string;
  by: string;
  link?: string;
  /** Seconds into the episode. */
  position?: number;
  itemGuid?: string;
  showGuid?: string;
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function externalIds(item: SharedItem): string[][] {
  const tags: string[][] = [];
  if (item.itemGuid) tags.push(['i', `podcast:item:guid:${item.itemGuid}`, ...(item.link ? [item.link] : [])], ['k', 'podcast:item:guid']);
  if (item.showGuid) tags.push(['i', `podcast:guid:${item.showGuid}`], ['k', 'podcast:guid']);
  if (item.link) tags.push(['r', item.link]);
  return tags;
}

export function shareNote(item: SharedItem, nowSeconds: number): EventTemplate {
  const at = item.position && item.position > 0 ? ` (at ${clock(item.position)})` : '';
  const lines = [`Listening to “${item.title}” from ${item.by}${at}`];
  if (item.link) lines.push(item.link);
  return { kind: 1, created_at: nowSeconds, tags: externalIds(item), content: lines.join('\n\n') };
}

export function boostNote(item: SharedItem, sats: number, message: string, nowSeconds: number): EventTemplate {
  const lines = [`Boosted “${item.title}” from ${item.by} with ${sats.toLocaleString('en')} sats`];
  if (message.trim()) lines.push(`“${message.trim()}”`);
  if (item.link) lines.push(item.link);
  return { kind: 1, created_at: nowSeconds, tags: [...externalIds(item), ['t', 'boostagram']], content: lines.join('\n\n') };
}
