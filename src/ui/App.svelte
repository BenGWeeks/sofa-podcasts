<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { QR_BOOSTS, WALLET } from '../../shared/features.ts';
  import { app } from '../lib/app.svelte.ts';
  import { focusContent, focusEl, focusInitial, focusables, moveFocus, topScope } from '../lib/nav/focus.ts';
  import { isArrow, isBrowserBack, withModifier, zeroOpensNowPlaying } from '../lib/nav/keys.ts';
  import type { Tab } from '../lib/nav/router.svelte.ts';
  import AccountButton from './parts/AccountButton.svelte';
  import Icon from './parts/Icon.svelte';
  import Logo from './parts/Logo.svelte';
  import MiniPlayer from './parts/MiniPlayer.svelte';
  import Toasts from './parts/Toasts.svelte';
  import Home from './screens/Home.svelte';
  import Library from './screens/Library.svelte';
  import Search from './screens/Search.svelte';
  import Settings from './screens/Settings.svelte';
  import ShowPage from './screens/ShowPage.svelte';
  import NowPlaying from './screens/NowPlaying.svelte';
  import Chapters from './screens/Chapters.svelte';
  import Transcript from './screens/Transcript.svelte';
  import AccountMenu from './dialogs/AccountMenu.svelte';
  import BoostDialog from './dialogs/BoostDialog.svelte';
  import ConfirmDialog from './dialogs/ConfirmDialog.svelte';
  import EpisodeDialog from './dialogs/EpisodeDialog.svelte';
  import KeyboardDialog from './dialogs/KeyboardDialog.svelte';
  import ListenDialog from './dialogs/ListenDialog.svelte';
  import PairDialog from './dialogs/PairDialog.svelte';
  import ShareDialog from './dialogs/ShareDialog.svelte';
  import WalletDialog from './dialogs/WalletDialog.svelte';

  const router = app.router;
  const TABS: { tab: Tab; label: string }[] = [
    { tab: 'home', label: 'Home' },
    { tab: 'search', label: 'Search' },
    { tab: 'library', label: 'Library' },
  ];

  const atRoot = (tab: Tab) => router.stack.length === 1 && router.tab === tab;
  /** From the menu: the focus stays on the menu, except for Search, which is there to be typed or spoken into. */
  function choose(tab: Tab) {
    if (tab === 'search' && !atRoot('search')) router.openTab({ name: 'search' });
    else router.tabTo({ name: tab });
  }

  let media: HTMLVideoElement;
  let mainEl: HTMLElement;
  let scrolled = $state(false);
  const screen = $derived(router.current.screen);
  const fullscreen = $derived(screen.name === 'player' || screen.name === 'transcript');
  const showVideo = $derived(screen.name === 'player' && !!app.player.episode?.isVideo);

  onMount(() => {
    app.player.attach(media);
    void app.start().then(() => {
      // Deep links: /?q=<search> (Sofa's catalogue search prefix, or a voice assistant), /?feed=<feed URL>.
      const params = new URLSearchParams(location.search);
      const q = params.get('q');
      const feed = params.get('feed');
      if (q || feed) history.replaceState(history.state, '', location.pathname);
      if (q) {
        router.openTab({ name: 'search', query: q.slice(0, 200) }); // lands on the first result
      } else if (feed) router.push({ name: 'show', feedUrl: feed });
    });
    // Screens that load (a show's feed, search results) get focus when their content arrives.
    const observer = new MutationObserver(() => { if (pendingKey || router.contentFocus) placeFocus(); else recoverFocus(); });
    observer.observe(mainEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'data-autofocus', 'disabled'] });
    return () => { clearTimeout(recovery); observer.disconnect(); };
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
    // The router has moved on but the page still shows the last screen: its late changes must not
    // use up the new screen's focus.
    if (router.current !== lastEntry) return;
    if (pendingKey) {
      const el = focusables(topScope()).find((e) => e.dataset.key === pendingKey);
      if (el) { pendingKey = null; focusEl(el); return; }
      if (busy()) { blur(); return; }
      // It is not there any more: what the screen starts with, and never the menu.
      pendingKey = null;
      router.contentFocus = true;
    }
    if (!router.contentFocus) return;
    if (mainEl.contains(document.activeElement)) { router.contentFocus = false; return; }
    const result = focusContent(mainEl);
    if (result === 'wait') { blur(); return; }
    router.contentFocus = false;
    if (result === 'none') focusInitial(topScope());
  }

  /** What had the focus last, on the page itself. */
  let lastFocus: HTMLElement | null = null;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  /**
   * What had the focus went away by itself (a button replaced by what it was waiting for): focus
   * the same thing if it is back, else what the screen starts with, so OK always does something.
   */
  function recoverFocus(soon = 50) {
    if (document.activeElement !== document.body || !lastFocus) return;
    clearTimeout(recovery);
    // In a moment: whoever took it away may be about to place the focus themselves.
    recovery = setTimeout(() => {
      if (document.activeElement !== document.body || !lastFocus || router.dialogs.length || pendingKey || router.contentFocus) return;
      if (lastFocus.isConnected && !(lastFocus as HTMLButtonElement).disabled) return;
      pendingKey = lastFocus.dataset.key ?? null;
      if (!pendingKey) router.contentFocus = true;
      lastFocus = null;
      placeFocus();
    }, soon);
  }

  // A dialog acting for the signed-in account (Sign out, Allow posting, Share, the account menu)
  // goes if the account does: paired as someone else, or signed out, here or in another window.
  $effect(() => {
    const pairing = app.pairing;
    // The confirmation on top made this change itself (Sign out): it closes itself, and has said so.
    const top = router.dialogs.length - 1;
    const own = (i: number) => {
      const d = router.dialogs[i]!.dialog;
      return i === top && d.kind === 'confirm' && app.confirmingFor !== undefined && d.pairing === app.confirmingFor;
    };
    const index = router.dialogs.findIndex(({ dialog }, i) => 'pairing' in dialog && dialog.pairing !== undefined && dialog.pairing !== pairing && !own(i));
    if (index < 0) return;
    untrack(() => { router.closeDialogsFrom(index); app.toast('Signed-in account changed'); });
  });

  // Place focus after every screen change, and in every newly opened dialog.
  let lastDialogs = 0;
  let lastEntry: unknown = null;
  $effect(() => {
    const entry = router.current;
    // A new screen starts at its top, not where the last one was scrolled to.
    if (entry !== lastEntry) mainEl.scrollTop = 0;
    lastEntry = entry;
    const opened = router.dialogs.length > lastDialogs;
    const closedAll = router.dialogs.length === 0 && lastDialogs > 0;
    lastDialogs = router.dialogs.length;
    // The router puts the focus back where it was, if that is still there.
    if (closedAll) { void tick().then(() => recoverFocus(0)); return; }
    void tick().then(() => {
      if (opened || router.dialogs.length) { focusInitial(topScope(), opened ? null : router.restoreKey); return; }
      pendingKey = router.restoreKey;
      if (!pendingKey) router.contentFocus = true;
      placeFocus();
    });
  });

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented) return;
    if (app.player.handleMediaKey(e.key)) { e.preventDefault(); return; }
    // Sofa's Back reaches web apps as Alt+Left. The browser does the going back, as long as
    // nothing here cancels the key; a dialog that is waiting for something is told straight away.
    if (isBrowserBack(e)) { router.leaving(); return; }
    if (withModifier(e)) return;
    // The remote's 0: Now Playing, from anywhere (the bar's button says so).
    if (zeroOpensNowPlaying(e, { episode: !!app.player.episode, dialogs: router.dialogs.length, screen: router.current.screen.name })) {
      e.preventDefault();
      router.push({ name: 'player' });
      return;
    }
    if (isArrow(e)) {
      e.preventDefault();
      router.contentFocus = false; // the user is moving focus themselves
      pendingKey = null;
      moveFocus(e.key);
      return;
    }
    // Escape and Backspace do the same as Back, on a keyboard.
    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'GoBack') {
      e.preventDefault();
      router.back();
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<!-- One media element for the whole app: it plays audio, and shows video on the Now playing screen. -->
<video bind:this={media} class="media" class:visible={showVideo} playsinline></video>

<div class="page" data-focus-scope onfocusin={(e) => { lastFocus = e.target as HTMLElement; }}>
  {#if !fullscreen}
    <header>
      <Logo />
      <nav>
        {#each TABS as t (t.tab)}
          <button class="tab" class:active={atRoot(t.tab)} data-focusable data-key="tab-{t.tab}" onclick={() => choose(t.tab)}>
            {#if t.tab === 'search'}<Icon name="search" />{/if}{t.label}
          </button>
        {/each}
      </nav>
      <button class="tab gear" class:active={atRoot('settings')} data-focusable data-key="tab-settings" aria-label="Settings" onclick={() => choose('settings')}><Icon name="settings" /></button>
      <span class="me">
        {#if app.player.playing}<i class="onair" title="Playing" aria-label="Playing"></i>{/if}
        <AccountButton />
      </span>
    </header>
  {/if}

  <main bind:this={mainEl} onscroll={() => (scrolled = mainEl.scrollTop > 4)} class:scrolled class:fullscreen class:with-mini={!fullscreen && !!app.player.episode}>
    {#key router.current}
      {#if screen.name === 'home'}<Home />
      {:else if screen.name === 'library'}<Library />
      {:else if screen.name === 'search'}<Search query={screen.query} />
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
  {:else if (QR_BOOSTS || WALLET) && dialog.kind === 'boost'}<BoostDialog {dialog} />
  {:else if WALLET && dialog.kind === 'add-wallet'}<WalletDialog />
  {:else if dialog.kind === 'listen'}<ListenDialog {dialog} />
  {:else if dialog.kind === 'share'}<ShareDialog {dialog} />
  {:else if dialog.kind === 'pair'}<PairDialog />
  {:else if dialog.kind === 'account'}<AccountMenu {dialog} />
  {:else if dialog.kind === 'episode'}<EpisodeDialog {dialog} />
  {/if}
{/each}

<Toasts />

<style>
  .media { position: fixed; inset: 0; width: 100%; height: 100%; background: #000; object-fit: contain; opacity: 0; pointer-events: none; z-index: 0; }
  .media.visible { opacity: 1; }
  .page { position: relative; z-index: 1; height: 100%; display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 3rem; padding: 1.8rem 4rem 1rem; }
  nav { display: flex; gap: 1rem; flex: 1; }
  .tab { display: inline-flex; align-items: center; gap: 0.6rem; padding: 0.7rem 1.6rem; border-radius: 999px; font-size: 1.6rem; font-weight: 700; color: var(--muted); position: relative; }
  .tab :global(.icon) { width: 1.8rem; height: 1.8rem; }
  /* The tab you are on, when the focus is elsewhere. */
  .tab.active:not(:focus) { color: var(--fg); background: var(--surface-2); }
  .gear { padding: 0.9rem; border-radius: 50%; }
  .gear :global(.icon) { width: 2.6rem; height: 2.6rem; }
  .me { display: inline-flex; align-items: center; gap: 1.2rem; }
  .onair { flex: none; width: 1rem; height: 1rem; border-radius: 50%; background: var(--fg); }
  main { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 1.5rem 4rem 4rem; scrollbar-width: none; }
  main.with-mini { padding-bottom: 11rem; }
  /* Scrolled content fades out under the header instead of being cut off. */
  main.scrolled { mask-image: linear-gradient(transparent, #000 3.5rem); }
  main.fullscreen { padding: 0; }
</style>
