<script lang="ts">
  import { QR_BOOSTS, WALLET } from '../../../shared/features.ts';
  import { app } from '../../lib/app.svelte.ts';
  import { openShow } from '../actions.ts';
  import Grid from '../parts/Grid.svelte';
  import Icon from '../parts/Icon.svelte';
  import Tile from '../parts/Tile.svelte';
  import UpNext from '../parts/UpNext.svelte';
  const lib = app.library;

  async function refresh() {
    if (lib.refreshing) return;
    const { failed } = await lib.refreshAll();
    app.toast(failed.length ? `Couldn't refresh: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : 'All shows are up to date', failed.length ? 'error' : 'ok');
  }
  const unplayed = (key: string) => (lib.episodes[key] ?? []).filter((e) => !lib.progress[e.id]?.played).length;
</script>

<section>
  <h1>Library</h1>
  <UpNext />
  <div class="row head section" data-focus-row>
    <h2>Your shows</h2>
    {#if lib.subscribedKeys.length}
      <span class="muted">{lib.subscribedKeys.length} subscribed</span>
      <button class="btn" data-focusable data-key="lib-refresh" aria-disabled={lib.refreshing} onclick={refresh}><Icon name="refresh" />{lib.refreshing ? 'Refreshing…' : 'Refresh all'}</button>
    {/if}
  </div>
  {#if lib.subscribedKeys.length}
    <div class="shows">
      <Grid>
        {#each lib.subscribedKeys as key (key)}
          {@const show = lib.shows[key]!}
          <Tile key="lib-{key}" title={show.title} subtitle={lib.stale[key] ? 'Couldn’t check for new episodes' : `${unplayed(key)} unplayed`} image={show.image} badge={(QR_BOOSTS || WALLET) && show.value ? '⚡' : ''} onclick={() => openShow(key, show.title, show.image)} />
        {/each}
      </Grid>
    </div>
  {:else}
    <p class="muted none">Subscribe on any show’s page and it appears here.</p>
    <button class="btn primary" data-focusable data-key="lib-find" onclick={() => app.router.openTab({ name: 'home' })}>Find shows</button>
  {/if}
</section>

<style>
  .head { gap: 1.6rem; margin-bottom: 1.2rem; }
  .head h2 { margin: 0; }
  .none { margin-bottom: 1.4rem; }
  .head .btn { margin-left: auto; }
</style>
