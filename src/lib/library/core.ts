/** The library's rules, as plain functions (library.svelte.ts keeps the state and saves it). */
import type { Episode, Progress } from '../types.ts';

/** Within this many seconds of the end counts as finished. */
export const FINISHED_MARGIN = 30;

export function isFinished(position: number, duration: number): boolean {
  return duration > 0 && position >= Math.max(duration - FINISHED_MARGIN, duration * 0.97);
}

export function recordProgress(previous: Progress | undefined, position: number, duration: number, now: number): Progress {
  const d = duration > 0 ? duration : previous?.duration ?? 0;
  const played = (previous?.played ?? false) || isFinished(position, d);
  return { position: Math.max(0, position), duration: d, played, updatedAt: now };
}

/**
 * Where to start an episode: a little before where it was left, or the start if it was left at
 * the end. An episode played before and being heard again resumes too: `played` stays set.
 */
export function resumePosition(progress: Progress | undefined): number {
  if (!progress || isFinished(progress.position, progress.duration)) return 0;
  return progress.position > 10 ? progress.position - 3 : 0;
}

export function setPlayed(previous: Progress | undefined, played: boolean, now: number): Progress {
  return { position: 0, duration: previous?.duration ?? 0, played, updatedAt: now };
}

/** Progress of episodes that are in no list any more is kept this long. */
export const KEEP_PROGRESS_DAYS = 180;

/** Ids of progress nothing needs: the episode is in no list, and was last heard long ago. */
export function staleProgress(progress: Record<string, Progress>, known: (id: string) => boolean, now: number): string[] {
  const oldest = now - KEEP_PROGRESS_DAYS * 86_400_000;
  return Object.entries(progress).filter(([id, p]) => p.updatedAt < oldest && !known(id)).map(([id]) => id);
}

/** Part-heard episodes that are listed and kept, the latest: the oldest go first. */
export const KEEP_STARTED = 30;

/** Begun, and not finished. */
export const isPartHeard = (p: Progress | undefined): boolean => !!p && !p.played && p.position > 10;

/** Part-heard, most recently listened first. */
export function inProgress(progress: Record<string, Progress>, episodes: Map<string, Episode>, limit = KEEP_STARTED): Episode[] {
  return Object.entries(progress)
    .filter(([id, p]) => isPartHeard(p) && episodes.has(id))
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, limit)
    .map(([id]) => episodes.get(id)!);
}

/** The newest unplayed episodes across subscriptions, newest first. */
export function newEpisodes(episodesByShow: Record<string, Episode[]>, subscribed: string[], progress: Record<string, Progress>, options: { limit?: number; maxAgeDays?: number; now?: number } = {}): Episode[] {
  const now = options.now ?? Date.now();
  const oldest = now - (options.maxAgeDays ?? 30) * 86_400_000;
  return subscribed
    .flatMap((key) => episodesByShow[key] ?? [])
    .filter((e) => e.pubDate >= oldest && !progress[e.id]?.played)
    .sort((a, b) => b.pubDate - a.pubDate)
    .slice(0, options.limit ?? 40);
}

/** Add to the up-next queue (at the end, or next), without duplicates. */
export function enqueue(queue: Episode[], episode: Episode, position: 'next' | 'last' = 'last'): Episode[] {
  const rest = queue.filter((e) => e.id !== episode.id);
  return position === 'next' ? [episode, ...rest] : [...rest, episode];
}

export function dequeue(queue: Episode[], id: string): Episode[] {
  return queue.filter((e) => e.id !== id);
}

export function moveInQueue(queue: Episode[], id: string, delta: -1 | 1): Episode[] {
  const i = queue.findIndex((e) => e.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= queue.length) return queue;
  const next = [...queue];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** Human durations for the TV: "1 h 5 min", "42 min", "3:07". */
export function formatDuration(seconds: number): string {
  if (!seconds || seconds < 0) return '';
  const h = Math.floor(seconds / 3600), m = Math.round((seconds % 3600) / 60);
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return `${Math.max(1, m)} min`;
}

export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(r).padStart(2, '0')}`;
}

export function formatDate(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const days = Math.floor((now - ms) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}
