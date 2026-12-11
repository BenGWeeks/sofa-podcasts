<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { LIGHTNING_ROW } from '../../../shared/api.ts';
  import { charts } from '../../lib/charts.svelte.ts';
  import { focusAdded } from '../../lib/nav/focus.ts';
  import { openNostrEpisode, openShow, openSummary } from '../actions.ts';
  import { comments } from '../comments.ts';
  import { nostrHome } from '../nostr-home.ts';
  import NostrTile from '../parts/NostrTile.svelte';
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
  // Only the discovery rows switched on in Settings → Discovery; with none, only your own rows.
  charts.enabled = (id) => (id === LIGHTNING_ROW.id ? app.sources.lightning : app.sources.apple);
  /** The first discovery row: the one that says when nothing has come yet. */
  const lead = $derived(charts.shown[0]);
  /** The first row with shows in it, whichever source it is from: it has the first focus. */
  const first = $derived(charts.shown.find((r) => r.results.length));
  /** A row still on its way (nothing in any yet): there is nothing to focus until one comes. */
  const waiting = $derived(!first && charts.shown.some((r) => r.phase === 'idle' || r.phase === 'loading'));
  const discovery = $derived(!!lead);
  // A row switched on later (the server's config arrives after Home opens, or a switch changes): load it now.
  $effect(() => { if (charts.shown.length) untrack(() => void charts.refresh()); });
  const unplayed = (key: string) => (lib.episodes[key] ?? []).filter((e) => !lib.progress[e.id]?.played).length;

  /** An OPML file waiting in the import folder can be imported with the remote alone: only then is it offered. */
  let opmlFiles = $state(0);
  onMount(() => {
    void api.opmlFiles().then((o) => { opmlFiles = o.files.length; }, () => undefined);
    return charts.watch();
  });
  // The rows from Nostr (no key needed): asked for on opening (at most every few minutes), again
  // when the account, the switch or Podcast Index (which can name more) changes; stopped when Home goes.
  $effect(() => {
    void app.nostrPubkey; void app.sources.lightning; void app.relaysKnown; void lib.loaded; void comments.enabled;
    untrack(() => void nostrHome.refresh());
  });
  onMount(() => () => nostrHome.stop());
  const onNostr = $derived(nostrHome.shownEveryone);
  const fromFollows = $derived(nostrHome.shownFriends);
</script>

<!-- aria-busy until there is something to focus: the App then goes to the first show or episode. -->
<section aria-busy={!lib.loaded || (fresh && waiting)}>
  <h1>{greeting}</h1>
  {#if fresh && discovery}<p class="muted intro">Pick a show to listen. Subscribe, and its new episodes appear here first.</p>{/if}
  {#if fresh && !discovery}
    <p class="muted intro">Apple Podcasts and Lightning shows are off, so there is nothing to suggest. Paste a show’s feed address, or turn a source on in Settings.</p>
    <div class="row off">
      <button class="btn" data-focusable data-autofocus data-key="home-search" onclick={() => app.router.openTab({ name: 'search' })}>Paste a feed address</button>
      <button class="btn" data-focusable data-key="home-settings" onclick={() => app.router.openTab({ name: 'settings' })}>Turn on a source in Settings</button>
    </div>
  {/if}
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

  {#if fromFollows.length}
    <div class="section" data-row="nostr-follows">
      <h2>From people you follow</h2>
      <Shelf>{#each fromFollows as e (e.key)}<NostrTile episode={e} person key="home-follows-{e.key}" onclick={() => void openNostrEpisode(e, nostrHome.friendsOf)} />{/each}</Shelf>
    </div>
  {/if}
  {#if onNostr.length}
    <div class="section" data-row="nostr-now">
      <h2>On Nostr now</h2>
      <Shelf>{#each onNostr as e (e.key)}<NostrTile episode={e} key="home-nostr-{e.key}" onclick={() => void openNostrEpisode(e)} />{/each}</Shelf>
    </div>
  {/if}

  {#each charts.shown as row (row.id)}
    {#if row.results.length}
      <div class="section">
        <h2>{row.title}</h2>
        <Shelf>
          {#each row.results as r, i (r.itunesId ?? r.feedUrl)}
            <Tile key="home-{row.id}-{r.itunesId ?? r.feedUrl}" autofocus={fresh && row === first && i === 0} title={r.title} subtitle={r.author} image={r.image} badge={r.feedUrl && lib.isSubscribed(r.feedUrl) ? '✓' : ''} value={!!r.value} onclick={() => void openSummary(r)} />
          {/each}
        </Shelf>
      </div>
    {:else if row === lead && lib.loaded && !first}
      <div class="section">
        <h2>{row.title}</h2>
        {#if row.phase === 'error'}
          <p class="muted">{row.id === LIGHTNING_ROW.id ? 'Podcast Index isn’t answering.' : 'The charts aren’t answering.'} Trying again by itself; Search works meanwhile.</p>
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
  .opml, .off { margin-top: 1.4rem; }
  .list { display: grid; gap: 1.2rem; }
  .head { gap: 1.6rem; margin-bottom: 1.4rem; }
  .head h2 { margin: 0; }
  .more, .retry { margin-top: 1.4rem; }
</style>
