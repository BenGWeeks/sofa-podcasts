/**
 * Home's chart rows (Trending and a few categories), kept while the app runs so coming back to
 * Home is instant. The server keeps the last good ones on disk, so these nearly always arrive
 * at once; when there are none yet, they are asked for again by themselves.
 */
import { CHARTS, type ChartId, type PodcastSummary } from '../../shared/api.ts';
import { api } from './api.ts';

const CACHE_MS = 10 * 60_000;
export const CHART_RETRY_MS = 10_000;

export interface ChartRow {
  id: ChartId;
  title: string;
  results: PodcastSummary[];
  phase: 'idle' | 'loading' | 'ready' | 'error';
}

export class Charts {
  rows = $state<ChartRow[]>(CHARTS.map(({ id, title }) => ({ id, title, results: [], phase: 'idle' })));
  top = $derived(this.rows[0]!);
  #at = new Map<ChartId, number>();
  #load: (id: ChartId) => Promise<PodcastSummary[]>;

  constructor(load: (id: ChartId) => Promise<PodcastSummary[]> = api.chart) { this.#load = load; }

  /** Load what is missing or old. A row that already shows something keeps showing it meanwhile. */
  async refresh(now = Date.now()): Promise<void> {
    await Promise.all(this.rows.map(async (row) => {
      if (row.phase === 'loading' || (row.results.length && now - (this.#at.get(row.id) ?? 0) < CACHE_MS)) return;
      row.phase = 'loading';
      try {
        const results = await this.#load(row.id);
        if (results.length) { row.results = results; this.#at.set(row.id, now); }
        row.phase = row.results.length ? 'ready' : 'error';
      } catch { row.phase = row.results.length ? 'ready' : 'error'; }
    }));
  }

  /** While Home is open: load, and try again every few seconds while a row is missing. */
  watch(): () => void {
    void this.refresh();
    const timer = setInterval(() => { if (this.rows.some((r) => !r.results.length)) void this.refresh(); }, CHART_RETRY_MS);
    return () => clearInterval(timer);
  }
}

export const charts = new Charts();
