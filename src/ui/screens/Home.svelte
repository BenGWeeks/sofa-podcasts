<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { charts } from '../../lib/charts.svelte.ts';
  import { focusAdded } from '../../lib/nav/focus.ts';
  import { openShow, openSummary } from '../actions.ts';
  import EpisodeCard from '../parts/EpisodeCard.svelte';
  import EpisodeRow from '../parts/EpisodeRow.svelte';
  import Shelf from '../parts/Shelf.svelte';
  import Tile from '../parts/Tile.svelte';
  const lib = app.library;
  // Back from an episode further down: the list is as long as it was.
  const entry = untrack(() => app.router.current);
  let more = $state((untrack(() => entry.kept) as number | undefined) ?? 3);
  let list: HTMLElement | undefined = $state();
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const subscribed = $derived(lib.subscribedKeys.length > 0);
  // Nothing of your own yet: the charts are the page.
  const fresh = $derived(lib.loaded && !subscribed && !lib.continueListening.length);
  const top = $derived(charts.top);
  const unplayed = (key: string) => (lib.episodes[key] ?? []).filter((e) => !lib.progress[e.id]?.played).length;

  /** An OPML file waiting in the import folder can be imported with the remote alone: only then is it offered. */
  let opmlFiles = $state(0);
  onMount(() => {
    void api.opmlFiles().then((o) => { opmlFiles = o.files.length; }, () => undefined);
    return charts.watch();
  });
</script>

<!-- aria-busy until there is something to focus: the App then goes to the first show or episode. -->
<section aria-busy={!lib.loaded || (fresh && !top.results.length && top.phase !== 'error')}>
  <h1>{greeting}</h1>
  {#if fresh}<p class="muted intro">Pick a show to listen. Subscribe, and its new episodes appear here first.</p>{/if}
  {#if fresh && opmlFiles}
    <button class="btn opml" data-focusable data-key="home-opml" onclick={() => app.router.openTab({ name: 'settings' })}>Import your shows from a file on this TV</button>
  {/if}

  {#if lib.continueListening.length}
    <div class="section">
      <h2>Continue listening</h2>
      <Shelf>{#each lib.continueListening as episode (episode.id)}<EpisodeCard {episode} />{/each}</Shelf>
    </div>
  {/if}

  {#if subscribed}
    <div class="section">
      <div class="head row">
        <h2>New episodes</h2>
        {#if lib.refreshing}<span class="muted small">Checking your shows…</span>{/if}
      </div>
      {#if lib.newEpisodes.length}
        <div class="list" bind:this={list}>
          {#each lib.newEpisodes.slice(0, more) as episode (episode.id)}<EpisodeRow {episode} showTitle />{/each}
        </div>
        {#if lib.newEpisodes.length > more}
          <button class="btn more" data-focusable data-key="home-more" onclick={() => { const from = more; entry.kept = more += 10; void focusAdded(list!, from); }}>Show more</button>
        {/if}
      {:else}
        <p class="muted">You’re all caught up: nothing new in the last 30 days.</p>
      {/if}
    </div>
    <div class="section">
      <h2>Your shows</h2>
      <Shelf>
        {#each lib.subscribedKeys as key (key)}
          {@const show = lib.shows[key]!}
          <Tile key="home-show-{key}" title={show.title} subtitle={`${unplayed(key)} unplayed`} image={show.image} onclick={() => openShow(key, show.title, show.image)} />
        {/each}
      </Shelf>
    </div>
  {/if}

  {#each charts.rows as row (row.id)}
    {#if row.results.length}
      <div class="section">
        <h2>{row.title}</h2>
        <Shelf>
          {#each row.results as r, i (r.itunesId ?? r.feedUrl)}
            <Tile key="home-{row.id}-{r.itunesId ?? r.feedUrl}" autofocus={fresh && row.id === 'top' && i === 0} title={r.title} subtitle={r.author} image={r.image} badge={r.feedUrl && lib.isSubscribed(r.feedUrl) ? '✓' : ''} onclick={() => void openSummary(r)} />
          {/each}
        </Shelf>
      </div>
    {:else if row.id === 'top' && lib.loaded}
      <div class="section">
        <h2>{row.title}</h2>
        {#if row.phase === 'error'}
          <p class="muted">The charts aren’t answering. Trying again by itself; Search works meanwhile.</p>
          <button class="btn retry" data-focusable data-autofocus={fresh ? '' : undefined} data-key="home-retry" onclick={() => app.router.openTab({ name: 'search' })}>Search for a show</button>
        {:else}
          <p class="muted">Loading shows…</p>
        {/if}
      </div>
    {/if}
  {/each}
</section>

<style>
  .intro { margin-top: 0.6rem; }
  .section { margin-top: 2.4rem; }
  .opml { margin-top: 1.4rem; }
  .list { display: grid; gap: 1.2rem; }
  .head { gap: 1.6rem; margin-bottom: 1.4rem; }
  .head h2 { margin: 0; }
  .more, .retry { margin-top: 1.4rem; }
</style>
