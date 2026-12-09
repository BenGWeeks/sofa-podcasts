<script lang="ts">
  import type { PodcastSummary } from '../../../shared/api.ts';
  import { api } from '../../lib/api.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { openShow } from '../actions.ts';
  import Grid from '../parts/Grid.svelte';
  import Icon from '../parts/Icon.svelte';
  import Tile from '../parts/Tile.svelte';

  let results = $state<PodcastSummary[]>([]);
  let phase = $state<'loading' | 'ready' | 'error'>('loading');
  let error = $state('');

  async function load() {
    phase = 'loading';
    try {
      results = await api.trending();
      phase = 'ready';
    } catch (e) {
      error = (e as Error).message;
      phase = 'error';
    }
  }
  void load();
</script>

<section>
  <div class="row head">
    <h1>Trending</h1>
    <span class="muted small">from {app.config.discovery === 'podcastindex' ? 'Podcast Index' : 'the Apple Podcasts charts'}</span>
    <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'search' })}><Icon name="search" />Search</button>
  </div>
  <div class="section">
    {#if phase === 'loading'}
      <p class="muted">Tuning in…</p>
    {:else if phase === 'error'}
      <div class="empty"><h2>Couldn't load trending shows</h2><p class="muted">{error}</p><button class="btn" data-focusable data-autofocus onclick={load}>Try again</button></div>
    {:else}
      <Grid>
        {#each results as r (r.feedUrl)}
          <Tile key="disc-{r.feedUrl}" title={r.title} subtitle={r.author} image={r.image} badge={app.library.isSubscribed(r.feedUrl) ? '✓' : ''} onclick={() => openShow(r.feedUrl, r.title, r.image)} />
        {/each}
      </Grid>
    {/if}
  </div>
</section>

<style>
  .head { gap: 2.4rem; }
  .head .btn { margin-left: auto; }
</style>
