/**
 * Podcasting 2.0 transcripts (podcast:transcript): WebVTT, SRT and JSON, turned into lines for
 * the big "lyrics" view. Word-level transcripts are grouped into readable lines.
 */
import type { Cue, TranscriptLink } from '../types.ts';

const PREFERENCE = ['application/json', 'text/vtt', 'application/x-subrip', 'application/srt', 'text/srt'];

/** The transcript to use: timed formats only, in order of preference. */
export function pickTranscript(links: TranscriptLink[], language?: string): TranscriptLink | undefined {
  const timed = links.filter((l) => PREFERENCE.includes(l.type));
  const lang = language?.slice(0, 2).toLowerCase();
  const rank = (l: TranscriptLink) => PREFERENCE.indexOf(l.type) + (lang && l.language && !l.language.toLowerCase().startsWith(lang) ? 10 : 0);
  return timed.sort((a, b) => rank(a) - rank(b))[0];
}

/** "01:02:03.456", "02:03.456" or "01:02:03,456" → seconds. */
export function parseTimestamp(value: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(value.trim());
  if (!m) return NaN;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] ?? '0').padEnd(3, '0')) / 1000;
}

function cleanCueText(raw: string): { text: string; speaker?: string } {
  const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(raw);
  const text = raw.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return voice ? { text, speaker: voice[1]!.trim() } : { text };
}

/** WebVTT or SRT: blocks with a "start --> end" line. */
export function parseTimedText(source: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of source.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timing = lines.findIndex((l) => l.includes('-->'));
    if (timing < 0) continue;
    const [a, b] = lines[timing]!.split('-->');
    const start = parseTimestamp(a ?? '');
    const end = parseTimestamp((b ?? '').trim().split(/\s+/)[0] ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    let speaker: string | undefined;
    const body = lines.slice(timing + 1).join(' ');
    const { text, speaker: voice } = cleanCueText(body);
    speaker = voice;
    if (text) cues.push(speaker ? { start, end, text, speaker } : { start, end, text });
  }
  return cues;
}

export function parseJsonTranscript(json: unknown): Cue[] {
  const segments = (json as { segments?: unknown })?.segments;
  if (!Array.isArray(segments)) return [];
  return segments.flatMap((s) => {
    const r = s as Record<string, unknown>;
    const start = Number(r.startTime), end = Number(r.endTime);
    const text = typeof r.body === 'string' ? r.body.trim() : '';
    if (!text || !Number.isFinite(start)) return [];
    const cue: Cue = { start, end: Number.isFinite(end) ? end : start, text };
    if (typeof r.speaker === 'string' && r.speaker.trim()) cue.speaker = r.speaker.trim();
    return [cue];
  });
}

/**
 * Join short cues into lines of up to `maxChars`, breaking at a speaker change, a pause, or
 * the end of a sentence once the line is long enough to read.
 */
export function groupCues(cues: Cue[], maxChars = 90): Cue[] {
  const out: Cue[] = [];
  let line: Cue | null = null;
  for (const cue of cues) {
    if (line) {
      const gap = cue.start - line.end;
      const tooLong = line.text.length + 1 + cue.text.length > maxChars;
      const sentenceDone = /[.!?…]["”’)]?$/.test(line.text) && line.text.length > maxChars / 3;
      if (tooLong || gap > 1.5 || cue.speaker !== line.speaker || sentenceDone) {
        out.push(line);
        line = null;
      }
    }
    if (!line) line = { ...cue };
    else {
      line.text = `${line.text} ${cue.text}`.replace(/\s+([,.!?;:])/g, '$1');
      line.end = Math.max(line.end, cue.end);
    }
  }
  if (line) out.push(line);
  return out;
}

/** A day of speech is under this many lines. */
export const MAX_CUES = 50_000;
const MAX_CUE_TEXT = 1000;

/** Within reason, whatever the file says: a hostile one must not freeze the page. */
const capped = (cues: Cue[]): Cue[] => cues.slice(0, MAX_CUES).map((c) => (c.text.length > MAX_CUE_TEXT ? { ...c, text: c.text.slice(0, MAX_CUE_TEXT) } : c));

export function parseTranscript(source: string, type: string): Cue[] {
  if (type === 'application/json') {
    try { return groupCues(capped(parseJsonTranscript(JSON.parse(source)))); } catch { return []; }
  }
  return groupCues(capped(parseTimedText(source)));
}

/** The line being spoken at `time`: the last that has started (binary search). */
export function cueAt(cues: Cue[], time: number): number {
  let lo = 0, hi = cues.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.start <= time) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}
