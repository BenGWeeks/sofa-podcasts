<script lang="ts">
  import type { PodcastSummary } from '../../../shared/api.ts';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { focusEl } from '../../lib/nav/focus.ts';
  import { isArrow, zeroOpensNowPlaying } from '../../lib/nav/keys.ts';
  import { openShow, openSummary } from '../actions.ts';
  import Grid from '../parts/Grid.svelte';
  import Keyboard from '../parts/Keyboard.svelte';
  import Tile from '../parts/Tile.svelte';

  import { onDestroy, tick, untrack } from 'svelte';
  let { query = '' }: { query?: string } = $props();
  // The screen is rebuilt for each new deep link, so the first query is all it needs.
  const initial = untrack(() => query);
  /** The remote's 0 opens Now Playing from the results, the tabs and the bar; in the keyboard it types a 0. */
  const zeroHere = (e: KeyboardEvent) => zeroOpensNowPlaying(e, { episode: !!app.player.episode, dialogs: app.router.dialogs.length, screen: 'search' });
  /** Back from a result: the same words, the same results (and the App focuses the same one). */
  interface Kept { text: string; searched: string; results: PodcastSummary[]; phase: 'idle' | 'loading' | 'ready' | 'error' | 'off' }
  const entry = untrack(() => app.router.current);
  const kept = untrack(() => entry.kept) as Kept | undefined;
  let text = $state(kept?.text ?? initial);
  let results = $state<PodcastSummary[]>(kept?.results ?? []);
  let phase = $state<Kept['phase']>(kept?.phase ?? 'idle');
  let searched = $state(kept?.searched ?? '');
  onDestroy(() => { entry.kept = { text, searched, results, phase } satisfies Kept; });
  let error = $state('');
  let resultsEl: HTMLElement;
  /** The newest search: an older, slower one must not replace its results. */
  let latest = 0;
  /** The arrows were used since the search began: the focus is the viewer's. */
  let moved = false;
  void app.checkDictation();

  async function run(q: string) {
    const term = q.trim();
    if (!term) return;
    const mine = ++latest;
    moved = false;
    searched = term;
    phase = 'loading';
    try {
      // A pasted feed address opens that feed directly.
      if (/^https?:\/\//i.test(term)) { openShow(term); phase = 'idle'; return; }
      // Podcast Index while the Lightning switch is on (with a key), else Apple while it is on.
      // Not before the server has said which sources are on.
      if (!app.sources.known) await app.sources.ready;
      if (!app.sources.known) await app.loadConfig(); // the server didn't answer at start: ask it again
      if (!app.sources.known) throw new Error('The app’s server is not answering');
      const source = app.sources.search;
      if (!source) { phase = 'off'; return; }
      const found = await api.search(term, source);
      if (mine !== latest) return;
      results = found;
      phase = 'ready';
      await tick();
      if (found.length && !moved && !app.router.dialogs.length) focusEl(resultsEl?.querySelector<HTMLElement>('[data-focusable]'));
    } catch (e) {
      if (mine !== latest) return;
      error = (e as Error).message;
      phase = 'error';
    }
  }
  // A deep link (/?q=…) searches straight away.
  // So does coming back to a search that had not finished.
  if (!kept && initial) void run(initial);
  else if (kept && (kept.phase === 'loading' || kept.phase === 'error' || kept.phase === 'off')) void run(kept.searched);

  function listen() {
    if (app.router.dialogs.length) return; // already listening
    app.router.openDialog({ kind: 'listen', onText: (words) => { text = words; void run(words); } });
  }
</script>

<svelte:window onkeydowncapture={(e) => { if (isArrow(e)) moved = true; }} />

<!-- aria-busy while searching: a deep link (/?q=) then lands on the first result. -->
<section class="search" aria-busy={phase === 'loading'}>
  <div class="kb">
    <h1>Search</h1>
    <Keyboard bind:value={text} submitLabel="Search" onsubmit={run} keyPrefix="search" autofocus={!results.length} onmic={app.config.dictation ? listen : undefined} leaves={zeroHere} />
  </div>
  <div class="results" bind:this={resultsEl}>
    {#if phase === 'loading'}
      <p class="muted">Searching for “{searched}”…</p>
    {:else if phase === 'error'}
      <p class="muted">Search failed: {error}</p>
    {:else if phase === 'off'}
      <p class="muted" data-key="search-off">Search is off. Turn on a source in Settings, or paste a feed address.</p>
    {:else if phase === 'ready'}
      <h2>{results.length ? `Shows for “${searched}”` : `Nothing found for “${searched}”`}</h2>
      {#if results.length}<p class="muted small from">From {results[0]!.source === 'podcastindex' ? 'Podcast Index' : 'Apple Podcasts'}{#if results.some((r) => r.value)} · the bolt marks shows you can tip{/if}</p>{/if}
      <Grid columns={3}>
        {#each results as r, i (i)}
          <Tile key="res-{r.feedUrl}" autofocus={i === 0} title={r.title} subtitle={r.author} image={r.image} value={!!r.value} onclick={() => void openSummary(r)} />
        {/each}
      </Grid>
    {:else if app.sources.known && !app.sources.search}
      <p class="muted" data-key="search-off">Search is off. Turn on a source in Settings, or paste a feed address.</p>
    {:else}
      <p class="muted">{app.config.dictation ? 'Press the microphone and say a show, a host or a topic, or type it and choose Search.' : 'Type a show, a host or a topic, then choose Search.'} You can also type or paste a feed address.</p>
    {/if}
  </div>
</section>

<style>
  .search { display: grid; grid-template-columns: 44rem 1fr; gap: 4rem; align-items: start; }
  .kb { display: grid; gap: 2rem; position: sticky; top: 0; }
  .results { display: grid; gap: 1.6rem; padding-top: 6rem; }
  .from { margin-top: -1rem; }
</style>
