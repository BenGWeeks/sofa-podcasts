<script lang="ts">
  import { untrack } from 'svelte';
  import { PAYMENTS } from '../../../shared/features.ts';
  import { app } from '../../lib/app.svelte.ts';
  import type { ParsedFeed } from '../../lib/feed/parse.ts';
  import { focusAdded } from '../../lib/nav/focus.ts';
  import { suggestedSatsPerMinute } from '../../lib/value.ts';
  import { playEpisode, sats } from '../actions.ts';
  import Artwork from '../parts/Artwork.svelte';
  import EpisodeRow from '../parts/EpisodeRow.svelte';
  import Icon from '../parts/Icon.svelte';
  import CommentsForShow from '../parts/CommentsForShow.svelte';

  let { feedUrl, title = '', image = '' }: { feedUrl: string; title?: string; image?: string } = $props();
  const lib = app.library;

  // Show what we already have at once (coming back to this page), then refresh it.
  const cached = untrack(() => {
    const s = lib.show(feedUrl), eps = lib.episodes[feedUrl];
    return s && eps ? { show: s, episodes: eps } : null;
  });
  let parsed = $state<ParsedFeed | null>(cached);
  let error = $state('');
  // Back from an episode further down: the list is as long as it was.
  const entry = untrack(() => app.router.current);
  let shown = $state((untrack(() => entry.kept) as number | undefined) ?? 20);
  let busy = $state(false);
  let list: HTMLElement | undefined = $state();

  async function load() {
    error = '';
    try { parsed = await lib.openShow(untrack(() => feedUrl)); } catch (e) { error = (e as Error).message || 'That feed could not be read'; }
  }
  void load();

  const show = $derived(parsed?.show);
  const episodes = $derived(show ? lib.episodes[show.key] ?? parsed?.episodes ?? [] : []);
  const subscribed = $derived(show ? lib.isSubscribed(show.key) : false);
  const streaming = $derived(show ? app.wallet.streamingShows.includes(show.key) : false);
  const suggested = $derived(suggestedSatsPerMinute(show?.value));

  async function toggleSubscribe() {
    if (!parsed || busy) return;
    busy = true;
    try {
      if (subscribed) {
        await lib.unsubscribe(parsed.show.key);
        app.toast(`Unsubscribed from ${parsed.show.title}`);
      } else {
        await lib.subscribe(parsed);
        app.toast(`Subscribed to ${parsed.show.title}`, 'ok');
      }
    } finally { busy = false; }
  }

  function toggleStreaming() {
    if (!show) return;
    if (streaming) {
      app.payments.setStreaming(show.key, false);
      app.refreshWallet();
      app.toast('Streaming sats off for this show');
      return;
    }
    if (!app.wallet.configured || !app.wallet.enabled) {
      app.toast('Connect a wallet and switch payments on in Settings first', 'error');
      return;
    }
    app.router.openDialog({
      kind: 'confirm',
      title: `Stream sats to ${show.title}?`,
      body: `While you listen to this show, ${sats(app.wallet.satsPerMinute)} a minute go to its value recipients, sent every five minutes. Today's budget (${sats(app.wallet.dailyBudgetSats)}) still applies. Turn it off here at any time.`,
      confirmLabel: 'Stream sats',
      onConfirm: () => {
        app.payments.setStreaming(show.key, true);
        app.refreshWallet();
        app.toast(`Streaming ${sats(app.wallet.satsPerMinute)}/min to ${show.title}`, 'ok');
      },
    });
  }
</script>

<!-- aria-busy until the feed is in: the App then focuses Subscribe (or Play latest). -->
<section aria-busy={!show && !error}>
  <div class="hero">
    <div class="art"><Artwork src={show?.image || image} title={show?.title || title} /></div>
    <div class="info">
      <p class="muted">{show?.author ?? ''}</p>
      <h1>{show?.title || title || 'Loading…'}</h1>
      {#if show?.description}<p class="desc clamp3 muted">{show.description}</p>{/if}
      {#if PAYMENTS && show?.value}
        <p class="v4v"><span class="pill">⚡ Value for value</span> {show.value.recipients.length} recipient{show.value.recipients.length === 1 ? '' : 's'}{#if suggested} · suggests {sats(suggested)}/min{/if}</p>
      {/if}
      {#if error}
        <p class="err">{error}</p>
        <button class="btn" data-focusable data-autofocus data-key="show-retry" onclick={load}>Try again</button>
      {:else if show}
        <div class="row actions" data-focus-row>
          <button class="btn" class:primary={!subscribed} data-focusable data-autofocus={subscribed && episodes[0] ? undefined : ''} data-key="show-sub" onclick={toggleSubscribe} aria-disabled={busy}>
            <Icon name={subscribed ? 'check' : 'plus'} />{subscribed ? 'Subscribed' : 'Subscribe'}
          </button>
          {#if episodes[0]}
            <button class="btn" class:primary={subscribed} data-focusable data-autofocus={subscribed ? '' : undefined} data-key="show-latest" onclick={() => playEpisode(episodes[0]!, show)}><Icon name="play" />Play latest</button>
          {/if}
          {#if PAYMENTS && show.value}
            <button class="btn" class:on={streaming} data-focusable data-key="show-stream" onclick={toggleStreaming}><Icon name="stream" />Streaming sats: {streaming ? 'On' : 'Off'}</button>
          {/if}
        </div>
      {/if}
      {#if show}<CommentsForShow {show} />{/if}
    </div>
  </div>

  {#if episodes.length}
    <div class="section">
      <h2>Episodes</h2>
      <div class="list" bind:this={list}>
        {#each episodes.slice(0, shown) as episode (episode.id)}<EpisodeRow {episode} {show} />{/each}
      </div>
      {#if episodes.length > shown}
        <button class="btn more" data-focusable data-key="show-more" onclick={() => { const from = shown; entry.kept = shown += 20; void focusAdded(list!, from); }}>Show more ({episodes.length - shown} left)</button>
      {/if}
    </div>
  {/if}
</section>

<style>
  .hero { display: grid; grid-template-columns: 24rem 1fr; gap: 3.5rem; align-items: end; }
  .info { display: grid; gap: 1rem; align-content: end; }
  .desc { max-width: 70rem; }
  .actions { margin-top: 1rem; }
  .err { color: var(--danger); }
  .list { display: grid; gap: 1.2rem; }
  .more { margin-top: 1.6rem; }
</style>
