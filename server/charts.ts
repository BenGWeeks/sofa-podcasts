/**
 * The last good charts, on disk (charts.json in the app's own config folder), so one working
 * feed is enough for every later start: a slow or broken feed never leaves Home empty again.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PodcastSummary } from '../shared/api.ts';

export interface SavedChart {
  /** When it was fetched, ms. */
  at: number;
  results: PodcastSummary[];
}

export interface ChartStore {
  get(key: string): SavedChart | undefined;
  set(key: string, chart: SavedChart): void;
}

export class MemoryChartStore implements ChartStore {
  protected charts = new Map<string, SavedChart>();
  get(key: string): SavedChart | undefined { return this.charts.get(key); }
  set(key: string, chart: SavedChart): void { this.charts.set(key, chart); }
}

const isSummary = (v: unknown): v is PodcastSummary => {
  const r = v as PodcastSummary | null;
  return !!r && typeof r === 'object' && [r.feedUrl, r.title, r.author, r.image].every((s) => typeof s === 'string') && (!!r.feedUrl || typeof r.itunesId === 'string');
};

export class FileChartStore extends MemoryChartStore {
  #file: string;
  #onError: (e: unknown) => void;

  constructor(file: string, onError: (e: unknown) => void = () => undefined) {
    super();
    this.#file = file;
    this.#onError = onError;
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { return; /* none yet, or damaged: start afresh */ }
    const charts = (saved as { charts?: unknown } | null)?.charts;
    if (!charts || typeof charts !== 'object') return;
    for (const [key, chart] of Object.entries(charts as Record<string, Partial<SavedChart> | null>)) {
      const results = Array.isArray(chart?.results) ? chart.results.filter(isSummary) : [];
      if (results.length && typeof chart?.at === 'number') this.charts.set(key, { at: chart.at, results });
    }
  }

  override set(key: string, chart: SavedChart): void {
    super.set(key, chart);
    // Written beside the old file and swapped in, so a power cut never leaves half a file. Its own
    // name each time, so two servers (an update, say) never write into one another's.
    const tmp = `${this.#file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ charts: Object.fromEntries(this.charts) }), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.#file);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* the folder is the problem */ }
      this.#onError(e);
    }
  }
}
