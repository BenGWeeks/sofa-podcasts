/** Podcasting 2.0 JSON chapters (application/json+chapters). */
import type { Chapter } from '../types.ts';
import { safeUrl } from './xml.ts';

export function parseChapters(json: unknown, base?: string): Chapter[] {
  const list = (json as { chapters?: unknown })?.chapters;
  if (!Array.isArray(list)) return [];
  const out: Chapter[] = [];
  for (const raw of list.slice(0, 1000)) {
    const c = raw as Record<string, unknown>;
    const start = Number(c.startTime);
    if (!Number.isFinite(start) || start < 0) continue;
    const chapter: Chapter = { startTime: start, title: typeof c.title === 'string' ? c.title.trim().slice(0, 200) : '', toc: c.toc !== false };
    const end = Number(c.endTime);
    if (Number.isFinite(end) && end > start) chapter.endTime = end;
    const img = typeof c.img === 'string' ? safeUrl(c.img, base) : '';
    if (img) chapter.img = img;
    const url = typeof c.url === 'string' ? safeUrl(c.url, base) : '';
    if (url) chapter.url = url;
    out.push(chapter);
  }
  return out.sort((a, b) => a.startTime - b.startTime);
}

/** Index of the chapter playing at `time` (the last one that has started), or -1. */
export function chapterAt(chapters: Chapter[], time: number): number {
  let found = -1;
  for (let i = 0; i < chapters.length && chapters[i]!.startTime <= time; i++) found = i;
  return found;
}

/** The chapters shown in the list (toc !== false), with their index in the full list. */
export function tocChapters(chapters: Chapter[]): { chapter: Chapter; index: number }[] {
  return chapters.map((chapter, index) => ({ chapter, index })).filter(({ chapter }) => chapter.toc);
}
