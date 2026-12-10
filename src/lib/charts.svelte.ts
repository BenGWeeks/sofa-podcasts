/**
 * Home's chart rows (Trending and a few categories), kept while the app runs so coming back to
 * Home is instant. The server keeps the last good ones on disk, so these nearly always arrive
 * at once; when there are none yet, they are asked for again by themselves.
 */
import { CHARTS, type ChartId, type PodcastSummary } from '../../shared/api.ts';
import { api } from './api.ts';

const CACHE_MS = 10 * 60_000;
/** While Home stays open, its charts are looked at again this often. */
export const CHART_STALE_MS = 60 * 60_000;
export const CHART_RETRY_MS = 10_000;
/** Missing charts are asked for after 10 seconds, then 20, 40 and so on, up to this. */
export const CHART_RETRY_MAX_MS = 5 * 60_000;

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
  #busy = new Set<ChartId>();
  #load: (id: ChartId) => Promise<PodcastSummary[]>;

  constructor(load: (id: ChartId) => Promise<PodcastSummary[]> = api.chart) { this.#load = load; }

  /** Load what is missing or old. A row that already shows something keeps showing it meanwhile. */
  async refresh(now = Date.now()): Promise<void> {
    await Promise.all(this.rows.map(async (row) => {
      if (this.#busy.has(row.id) || (row.results.length && now - (this.#at.get(row.id) ?? 0) < CACHE_MS)) return;
      this.#busy.add(row.id);
      // Trying again behind an error keeps saying so: what is on the screen (and has the focus) stays.
      if (row.phase === 'idle') row.phase = 'loading';
      try {
        const results = await this.#load(row.id);
        if (results.length) row.results = results;
        row.phase = row.results.length ? 'ready' : 'error';
      } catch { row.phase = row.results.length ? 'ready' : 'error'; }
      if (row.results.length) this.#at.set(row.id, now);
      this.#busy.delete(row.id);
    }));
  }

  /** While Home is open: load, try again (less and less often) while a row is missing, and look again now and then. */
  watch(): () => void {
    void this.refresh();
    let wait = CHART_RETRY_MS, due = Date.now() + wait;
    const timer = setInterval(() => {
      const now = Date.now(), missing = this.rows.some((r) => !r.results.length);
      if (missing ? now < due : !this.rows.some((r) => now - (this.#at.get(r.id) ?? 0) > CHART_STALE_MS)) return;
      wait = missing ? Math.min(wait * 2, CHART_RETRY_MAX_MS) : CHART_RETRY_MS;
      due = now + wait;
      void this.refresh(now);
    }, CHART_RETRY_MS);
    return () => clearInterval(timer);
  }
}

export const charts = new Charts();
