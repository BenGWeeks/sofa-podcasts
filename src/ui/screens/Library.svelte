<script lang="ts">
  import { PAYMENTS } from '../../../shared/features.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { openShow } from '../actions.ts';
  import Grid from '../parts/Grid.svelte';
  import Icon from '../parts/Icon.svelte';
  import Tile from '../parts/Tile.svelte';
  const lib = app.library;

  async function refresh() {
    const { failed } = await lib.refreshAll();
    app.toast(failed.length ? `Couldn't refresh: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : 'All shows are up to date', failed.length ? 'error' : 'ok');
  }
  const unplayed = (key: string) => (lib.episodes[key] ?? []).filter((e) => !lib.progress[e.id]?.played).length;
</script>

<section>
  <div class="row head">
    <h1>Your shows</h1>
    <span class="muted">{lib.subscribedKeys.length} subscribed</span>
    <button class="btn" data-focusable onclick={refresh} disabled={lib.refreshing}><Icon name="refresh" />{lib.refreshing ? 'Refreshing…' : 'Refresh all'}</button>
  </div>
  {#if lib.subscribedKeys.length}
    <div class="section">
      <Grid>
        {#each lib.subscribedKeys as key (key)}
          {@const show = lib.shows[key]!}
          <Tile key="lib-{key}" title={show.title} subtitle={`${unplayed(key)} unplayed`} image={show.image} badge={PAYMENTS && show.value ? '⚡' : ''} onclick={() => openShow(key, show.title, show.image)} />
        {/each}
      </Grid>
    </div>
  {:else}
    <div class="empty section">
      <h2>No subscriptions yet</h2>
      <p class="muted">Subscribe from any show's page, or import an OPML file in Settings.</p>
      <button class="btn primary" data-focusable data-autofocus onclick={() => app.router.tabTo({ name: 'discover' })}>Discover shows</button>
    </div>
  {/if}
</section>

<style>
  .head { gap: 2.4rem; }
  .head .btn { margin-left: auto; }
</style>
