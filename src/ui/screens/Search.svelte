<script lang="ts">
  import type { PodcastSummary } from '../../../shared/api.ts';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { focusEl } from '../../lib/nav/focus.ts';
  import { openShow, openSummary } from '../actions.ts';
  import Grid from '../parts/Grid.svelte';
  import Keyboard from '../parts/Keyboard.svelte';
  import Tile from '../parts/Tile.svelte';

  import { tick, untrack } from 'svelte';
  let { query = '' }: { query?: string } = $props();
  // The screen is rebuilt for each new deep link, so the first query is all it needs.
  const initial = untrack(() => query);
  let text = $state(initial);
  let results = $state<PodcastSummary[]>([]);
  let phase = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  let searched = $state('');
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
      const found = await api.search(term);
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
  if (initial) void run(initial);

  function listen() {
    if (app.router.dialogs.length) return; // already listening
    app.router.openDialog({ kind: 'listen', onText: (words) => { text = words; void run(words); } });
  }
</script>

<svelte:window onkeydowncapture={(e) => { if (e.key.startsWith('Arrow')) moved = true; }} />

<!-- aria-busy while searching: a deep link (/?q=) then lands on the first result. -->
<section class="search" aria-busy={phase === 'loading'}>
  <div class="kb">
    <h1>Search</h1>
    <Keyboard bind:value={text} submitLabel="Search" onsubmit={run} keyPrefix="search" autofocus={!results.length} onmic={app.config.dictation ? listen : undefined} />
  </div>
  <div class="results" bind:this={resultsEl}>
    {#if phase === 'loading'}
      <p class="muted">Searching for “{searched}”…</p>
    {:else if phase === 'error'}
      <p class="muted">Search failed: {error}</p>
    {:else if phase === 'ready'}
      <h2>{results.length ? `Shows for “${searched}”` : `Nothing found for “${searched}”`}</h2>
      <Grid columns={3}>
        {#each results as r, i (i)}
          <Tile key="res-{r.feedUrl}" autofocus={i === 0} title={r.title} subtitle={r.author} image={r.image} onclick={() => void openSummary(r)} />
        {/each}
      </Grid>
    {:else}
      <p class="muted">{app.config.dictation ? 'Press the microphone and say a show, a host or a topic, or type it and choose Search.' : 'Type a show, a host or a topic, then choose Search.'} You can also type or paste a feed address.</p>
    {/if}
  </div>
</section>

<style>
  .search { display: grid; grid-template-columns: 44rem 1fr; gap: 4rem; align-items: start; }
  .kb { display: grid; gap: 2rem; position: sticky; top: 0; }
  .results { display: grid; gap: 1.6rem; padding-top: 6rem; }
</style>
