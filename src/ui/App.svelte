<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { PAYMENTS } from '../../shared/features.ts';
  import { app } from '../lib/app.svelte.ts';
  import { focusContent, focusEl, focusInitial, focusables, moveFocus, topScope } from '../lib/nav/focus.ts';
  import type { Tab } from '../lib/nav/router.svelte.ts';
  import Icon from './parts/Icon.svelte';
  import Logo from './parts/Logo.svelte';
  import MiniPlayer from './parts/MiniPlayer.svelte';
  import Toasts from './parts/Toasts.svelte';
  import Home from './screens/Home.svelte';
  import Library from './screens/Library.svelte';
  import Discover from './screens/Discover.svelte';
  import Search from './screens/Search.svelte';
  import Queue from './screens/Queue.svelte';
  import Settings from './screens/Settings.svelte';
  import ShowPage from './screens/ShowPage.svelte';
  import NowPlaying from './screens/NowPlaying.svelte';
  import Chapters from './screens/Chapters.svelte';
  import Transcript from './screens/Transcript.svelte';
  import BoostDialog from './dialogs/BoostDialog.svelte';
  import ConfirmDialog from './dialogs/ConfirmDialog.svelte';
  import EpisodeDialog from './dialogs/EpisodeDialog.svelte';
  import KeyboardDialog from './dialogs/KeyboardDialog.svelte';
  import PairDialog from './dialogs/PairDialog.svelte';
  import ShareDialog from './dialogs/ShareDialog.svelte';

  const router = app.router;
  const TABS: { tab: Tab; label: string }[] = [
    { tab: 'home', label: 'Home' },
    { tab: 'library', label: 'Library' },
    { tab: 'discover', label: 'Discover' },
    { tab: 'search', label: 'Search' },
    { tab: 'queue', label: 'Up next' },
    { tab: 'settings', label: 'Settings' },
  ];

  let media: HTMLVideoElement;
  let mainEl: HTMLElement;
  let scrolled = $state(false);
  const screen = $derived(router.current.screen);
  const fullscreen = $derived(screen.name === 'player' || screen.name === 'transcript');
  const showVideo = $derived(screen.name === 'player' && !!app.player.episode?.isVideo);

  let clock = $state('');
  function updateClock() { clock = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

  onMount(() => {
    app.player.attach(media);
    updateClock();
    const timer = setInterval(updateClock, 15_000);
    void app.start().then(() => {
      // Deep links: /?q=<search> (Sofa's catalogue search prefix, or a voice assistant), /?feed=<feed URL>.
      const params = new URLSearchParams(location.search);
      const q = params.get('q');
      const feed = params.get('feed');
      if (q || feed) history.replaceState(history.state, '', location.pathname);
      if (q) {
        router.tabTo({ name: 'search', query: q.slice(0, 200) });
        router.contentFocus = true; // land on the first result, not on the tab bar
      } else if (feed) router.push({ name: 'show', feedUrl: feed });
    });
    // Screens that load (a show's feed, search results) get focus when their content arrives.
    const observer = new MutationObserver(() => { if (pendingKey || router.contentFocus) placeFocus(); });
    observer.observe(mainEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'data-autofocus', 'disabled'] });
    return () => { clearInterval(timer); observer.disconnect(); };
  });

  /** Coming back to a screen: the element to focus again, if the screen is still loading it. */
  let pendingKey: string | null = null;
  const busy = () => !!mainEl.querySelector('[aria-busy="true"]');
  // Still loading: don't leave a tab looking chosen meanwhile.
  const blur = () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); };

  /**
   * Focus after a screen change, once the screen has what it needs: the element we left it on
   * (coming back), else, after opening it, its first meaningful item.
   */
  function placeFocus() {
    if (router.dialogs.length) return;
    if (pendingKey) {
      const el = focusables(topScope()).find((e) => e.dataset.key === pendingKey);
      if (el) { pendingKey = null; focusEl(el); return; }
      if (busy()) { blur(); return; }
      pendingKey = null;
      focusInitial(topScope());
      return;
    }
    if (!router.contentFocus) return;
    if (mainEl.contains(document.activeElement)) { router.contentFocus = false; return; }
    const result = focusContent(mainEl);
    if (result === 'wait') { blur(); return; }
    router.contentFocus = false;
    if (result === 'none') focusInitial(topScope());
  }

  // Place focus after every screen change, and in every newly opened dialog.
  let lastDialogs = 0;
  $effect(() => {
    void router.current;
    const opened = router.dialogs.length > lastDialogs;
    const closedAll = router.dialogs.length === 0 && lastDialogs > 0;
    lastDialogs = router.dialogs.length;
    if (closedAll) return; // the router puts focus back where it was
    void tick().then(() => {
      if (opened || router.dialogs.length) { focusInitial(topScope(), opened ? null : router.restoreKey); return; }
      pendingKey = router.restoreKey;
      if (pendingKey || router.contentFocus) placeFocus();
      else focusInitial(topScope());
    });
  });

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented) return;
    if (app.player.handleMediaKey(e.key)) { e.preventDefault(); return; }
    if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      router.contentFocus = false; // the user is moving focus themselves
      pendingKey = null;
      moveFocus(e.key);
      return;
    }
    // Sofa's Back reaches web apps as Alt+Left (handled by the browser as history back).
    // Escape and Backspace do the same on a keyboard.
    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'GoBack') {
      e.preventDefault();
      router.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<!-- One media element for the whole app: it plays audio, and shows video on the Now playing screen. -->
<video bind:this={media} class="media" class:visible={showVideo} playsinline></video>

<div class="page" data-focus-scope>
  {#if !fullscreen}
    <header>
      <Logo />
      <nav>
        {#each TABS as t (t.tab)}
          <button class="tab" class:active={router.stack.length === 1 && router.tab === t.tab} data-focusable data-key="tab-{t.tab}" onclick={() => router.tabTo({ name: t.tab })}>
            {#if t.tab === 'search'}<Icon name="search" />{/if}{t.label}
            {#if t.tab === 'queue' && app.library.queue.length}<span class="count">{app.library.queue.length}</span>{/if}
          </button>
        {/each}
      </nav>
      <span class="clock">{#if app.player.playing}<i class="onair" title="Playing"></i>{/if}{clock}</span>
    </header>
  {/if}

  <main bind:this={mainEl} onscroll={() => (scrolled = mainEl.scrollTop > 4)} class:scrolled class:fullscreen class:with-mini={!fullscreen && !!app.player.episode}>
    {#key router.current}
      {#if screen.name === 'home'}<Home />
      {:else if screen.name === 'library'}<Library />
      {:else if screen.name === 'discover'}<Discover />
      {:else if screen.name === 'search'}<Search query={screen.query} />
      {:else if screen.name === 'queue'}<Queue />
      {:else if screen.name === 'settings'}<Settings />
      {:else if screen.name === 'show'}<ShowPage feedUrl={screen.feedUrl} title={screen.title} image={screen.image} />
      {:else if screen.name === 'player'}<NowPlaying />
      {:else if screen.name === 'chapters'}<Chapters />
      {:else if screen.name === 'transcript'}<Transcript />
      {/if}
    {/key}
  </main>

  {#if !fullscreen}<MiniPlayer />{/if}
</div>

{#each router.dialogs as { dialog }, i (i)}
  {#if dialog.kind === 'confirm'}<ConfirmDialog {dialog} />
  {:else if dialog.kind === 'keyboard'}<KeyboardDialog {dialog} />
  {:else if PAYMENTS && dialog.kind === 'boost'}<BoostDialog {dialog} />
  {:else if dialog.kind === 'share'}<ShareDialog {dialog} />
  {:else if dialog.kind === 'pair'}<PairDialog />
  {:else if dialog.kind === 'episode'}<EpisodeDialog {dialog} />
  {/if}
{/each}

<Toasts />

<style>
  .media { position: fixed; inset: 0; width: 100%; height: 100%; background: #000; object-fit: contain; opacity: 0; pointer-events: none; z-index: 0; }
  .media.visible { opacity: 1; }
  .page { position: relative; z-index: 1; height: 100%; display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 3rem; padding: 1.8rem 4rem 1rem; }
  nav { display: flex; gap: 0.6rem; flex: 1; justify-content: center; }
  .tab { display: inline-flex; align-items: center; gap: 0.6rem; padding: 0.7rem 1.6rem; border-radius: 999px; font-size: 1.6rem; font-weight: 700; color: var(--muted); position: relative; }
  .tab :global(.icon) { width: 1.8rem; height: 1.8rem; }
  /* The tab you are on: a raised panel with a lime bar. The tab you are about to choose: lit lime. */
  .tab.active { color: var(--fg); background: var(--surface-2); box-shadow: inset 0 0 0 0.12rem var(--line); }
  .tab.active::after { content: ''; position: absolute; left: 50%; bottom: 0.35rem; width: 2.4rem; height: 0.3rem; margin-left: -1.2rem; border-radius: 1rem; background: var(--accent); }
  .tab:focus { background: var(--accent); color: var(--accent-ink); transform: scale(1.06); }
  .tab.active:focus { box-shadow: var(--glow); }
  .tab.active:focus::after { background: var(--accent-ink); }
  .count { font-size: var(--text-min); padding: 0 0.6rem; border-radius: 999px; background: var(--surface-3); color: var(--fg); }
  .tab:focus .count { background: var(--accent-ink); color: var(--accent); }
  .clock { font-variant-numeric: tabular-nums; font-size: 1.8rem; color: var(--muted); display: inline-flex; align-items: center; gap: 0.8rem; }
  .onair { width: 1rem; height: 1rem; border-radius: 50%; background: var(--accent); box-shadow: 0 0 1rem var(--accent); }
  main { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 1.5rem 4rem 4rem; scrollbar-width: none; }
  main.with-mini { padding-bottom: 11rem; }
  /* Scrolled content fades out under the header instead of being cut off. */
  main.scrolled { mask-image: linear-gradient(transparent, #000 3.5rem); }
  main.fullscreen { padding: 0; }
</style>
