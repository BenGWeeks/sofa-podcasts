<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
  import EpisodeCard from '../parts/EpisodeCard.svelte';
  import EpisodeRow from '../parts/EpisodeRow.svelte';
  import Icon from '../parts/Icon.svelte';
  const lib = app.library;
  let more = $state(15);
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
</script>

<section>
  <h1>{greeting}</h1>
  {#if lib.loaded && !lib.subscribedKeys.length && !lib.continueListening.length}
    <div class="empty section">
      <h2>Nothing on the shelf yet</h2>
      <p class="muted">Find shows in Discover, or bring your subscriptions over from another app with an OPML file (Settings → Library).</p>
      <div class="row">
        <button class="btn primary" data-focusable data-autofocus onclick={() => app.router.tabTo({ name: 'discover' })}><Icon name="radio" />Discover shows</button>
        <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'search' })}><Icon name="search" />Search</button>
        <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'settings' })}>Import subscriptions</button>
      </div>
    </div>
  {/if}

  {#if lib.continueListening.length}
    <div class="section">
      <h2>Continue listening</h2>
      <div class="shelf">
        {#each lib.continueListening as episode (episode.id)}<EpisodeCard {episode} />{/each}
      </div>
    </div>
  {/if}

  {#if lib.queue.length}
    <div class="section">
      <h2>Up next</h2>
      <div class="shelf">
        {#each lib.queue.slice(0, 12) as episode (episode.id)}<EpisodeCard {episode} />{/each}
      </div>
    </div>
  {/if}

  {#if lib.subscribedKeys.length}
    <div class="section">
      <div class="head row">
        <h2>New episodes</h2>
        {#if lib.refreshing}<span class="muted small">Checking your shows…</span>{/if}
      </div>
      {#if lib.newEpisodes.length}
        <div class="list">
          {#each lib.newEpisodes.slice(0, more) as episode (episode.id)}<EpisodeRow {episode} showTitle />{/each}
        </div>
        {#if lib.newEpisodes.length > more}
          <button class="btn more" data-focusable onclick={() => (more += 15)}>Show more</button>
        {/if}
      {:else}
        <p class="muted">You're all caught up: nothing new in the last 30 days.</p>
      {/if}
    </div>
  {/if}
</section>

<style>
  .shelf { display: flex; gap: 1.2rem; overflow-x: auto; overflow-y: visible; padding: 1rem 0.5rem 1.5rem; margin: -1rem -0.5rem 0; scrollbar-width: none; }
  .list { display: grid; gap: 1.2rem; }
  .head { justify-content: space-between; margin-bottom: 1.4rem; }
  .head h2 { margin: 0; }
  .more { margin-top: 1.6rem; }
</style>
