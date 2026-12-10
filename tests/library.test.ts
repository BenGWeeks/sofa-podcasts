import { describe, expect, it } from 'vitest';
import { dequeue, enqueue, formatClock, formatDuration, inProgress, isFinished, moveInQueue, newEpisodes, recordProgress, resumePosition, setPlayed } from '../src/lib/library/core.ts';
import type { Episode, Progress } from '../src/lib/types.ts';

const ep = (id: string, pubDate: number, showKey = 's1'): Episode => ({
  id, showKey, guid: id, title: id, description: '', pubDate, duration: 3600,
  enclosure: { url: `https://example.com/${id}.mp3`, type: 'audio/mpeg', length: 0 }, image: '', link: '', transcripts: [], isVideo: false,
});

describe('progress', () => {
  it('marks an episode played near the end', () => {
    expect(isFinished(3580, 3600)).toBe(true);
    expect(isFinished(3000, 3600)).toBe(false);
    expect(isFinished(10, 0)).toBe(false);
    expect(recordProgress(undefined, 3590, 3600, 1).played).toBe(true);
  });

  it('stays played once played, until marked unplayed', () => {
    const p = recordProgress({ position: 3599, duration: 3600, played: true, updatedAt: 0 }, 100, 3600, 1);
    expect(p.played).toBe(true);
    expect(setPlayed(p, false, 2)).toEqual({ position: 0, duration: 3600, played: false, updatedAt: 2 });
  });

  it('resumes a little before where it stopped', () => {
    expect(resumePosition(undefined)).toBe(0);
    expect(resumePosition({ position: 600, duration: 3600, played: false, updatedAt: 0 })).toBe(597);
    expect(resumePosition({ position: 5, duration: 3600, played: false, updatedAt: 0 })).toBe(0);
    // Heard before and started again: it resumes. Finished, or marked played: from the start.
    expect(resumePosition({ position: 600, duration: 3600, played: true, updatedAt: 0 })).toBe(597);
    expect(resumePosition({ position: 3590, duration: 3600, played: true, updatedAt: 0 })).toBe(0);
    expect(resumePosition(setPlayed({ position: 600, duration: 3600, played: false, updatedAt: 0 }, true, 1))).toBe(0);
  });
});

describe('lists', () => {
  const now = Date.UTC(2026, 11, 9);
  const day = 86_400_000;
  const episodes = { s1: [ep('a', now - day), ep('b', now - 3 * day), ep('old', now - 60 * day)], s2: [ep('c', now - 2 * day, 's2')], gone: [ep('x', now)] };

  it('new episodes: subscribed, recent, unplayed, newest first', () => {
    const progress: Record<string, Progress> = { b: { position: 0, duration: 0, played: true, updatedAt: 0 } };
    expect(newEpisodes(episodes, ['s1', 's2'], progress, { now }).map((e) => e.id)).toEqual(['a', 'c']);
  });

  it('continue listening: started and unfinished, latest first', () => {
    const index = new Map(Object.values(episodes).flat().map((e) => [e.id, e]));
    const progress: Record<string, Progress> = {
      a: { position: 100, duration: 3600, played: false, updatedAt: 5 },
      c: { position: 200, duration: 3600, played: false, updatedAt: 9 },
      b: { position: 3, duration: 3600, played: false, updatedAt: 10 },
      old: { position: 900, duration: 3600, played: true, updatedAt: 11 },
    };
    expect(inProgress(progress, index).map((e) => e.id)).toEqual(['c', 'a']);
  });

  it('queue: add, add next, no duplicates, move, remove', () => {
    let q = enqueue([], ep('a', 0));
    q = enqueue(q, ep('b', 0));
    q = enqueue(q, ep('c', 0), 'next');
    q = enqueue(q, ep('a', 0));
    expect(q.map((e) => e.id)).toEqual(['c', 'b', 'a']);
    q = moveInQueue(q, 'a', -1);
    expect(q.map((e) => e.id)).toEqual(['c', 'a', 'b']);
    expect(moveInQueue(q, 'c', -1)).toBe(q);
    expect(dequeue(q, 'a').map((e) => e.id)).toEqual(['c', 'b']);
  });
});

describe('formatting', () => {
  it('durations and clocks', () => {
    expect(formatDuration(3723)).toBe('1 h 2 min');
    expect(formatDuration(2700)).toBe('45 min');
    expect(formatDuration(0)).toBe('');
    expect(formatClock(3723)).toBe('1:02:03');
    expect(formatClock(65)).toBe('1:05');
  });
});
