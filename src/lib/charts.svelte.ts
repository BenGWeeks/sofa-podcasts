/**
 * Home's discovery rows (Apple's Trending and a few categories, and the Lightning shows), kept
 * while the app runs so coming back to Home is instant. The server keeps the last good ones on
 * disk, so these nearly always arrive at once; when there are none yet, they are asked for
 * again by themselves. Only the rows switched on (Settings → Discovery) are shown or asked for.
 */
import { CHARTS, LIGHTNING_ROW, type PodcastSummary, type RowId } from '../../shared/api.ts';
import { api } from './api.ts';

const CACHE_MS = 10 * 60_000;
/** While Home stays open, its charts are looked at again this often. */
export const CHART_STALE_MS = 60 * 60_000;
export const CHART_RETRY_MS = 10_000;
/** Missing charts are asked for after 10 seconds, then 20, 40 and so on, up to this. */
export const CHART_RETRY_MAX_MS = 5 * 60_000;

export interface ChartRow {
  id: RowId;
  title: string;
  results: PodcastSummary[];
  phase: 'idle' | 'loading' | 'ready' | 'error';
}

export class Charts {
  /** Apple's Trending first, then the Lightning shows, then Apple's categories. */
  rows = $state<ChartRow[]>([CHARTS[0], LIGHTNING_ROW, ...CHARTS.slice(1)].map(({ id, title }) => ({ id, title, results: [], phase: 'idle' })));
  /** Apple's Trending. */
  top = $derived(this.rows[0]!);
  /** Which rows are switched on: Home sets it from Settings → Discovery. */
  enabled = $state.raw<(id: RowId) => boolean>(() => true);
  /** The rows switched on. */
  shown = $derived(this.rows.filter((r) => this.enabled(r.id)));
  #at = new Map<RowId, number>();
  #busy = new Set<RowId>();
  #load: (id: RowId) => Promise<PodcastSummary[]>;

  constructor(load: (id: RowId) => Promise<PodcastSummary[]> = loadRow) { this.#load = load; }

  /** Load what is missing or old, of the rows switched on. A row that already shows something keeps showing it meanwhile. */
  async refresh(now = Date.now()): Promise<void> {
    await Promise.all(this.shown.map(async (row) => {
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
      const now = Date.now(), missing = this.shown.some((r) => !r.results.length);
      if (missing ? now < due : !this.shown.some((r) => now - (this.#at.get(r.id) ?? 0) > CHART_STALE_MS)) return;
      wait = missing ? Math.min(wait * 2, CHART_RETRY_MAX_MS) : CHART_RETRY_MS;
      due = now + wait;
      void this.refresh(now);
    }, CHART_RETRY_MS);
    return () => clearInterval(timer);
  }
}

const loadRow = (id: RowId): Promise<PodcastSummary[]> => (id === LIGHTNING_ROW.id ? api.lightning() : api.chart(id));

export const charts = new Charts(loadRow);
