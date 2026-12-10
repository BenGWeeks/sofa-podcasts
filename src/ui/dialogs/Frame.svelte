<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { focusInitial, topScope } from '../../lib/nav/focus.ts';
  let { title, children, wide = false }: { title: string; children: Snippet; wide?: boolean } = $props();
  let dialog: HTMLElement;
  // The button that had the focus went away (Share's while it signs and sends): focus what comes
  // instead (Done), so OK always does something.
  onMount(() => {
    const observer = new MutationObserver(() => { if (document.activeElement === document.body && topScope() === dialog) focusInitial(dialog); });
    observer.observe(dialog, { childList: true, subtree: true });
    return () => observer.disconnect();
  });
</script>

<div class="scrim">
  <div bind:this={dialog} class="dialog" class:wide data-focus-scope role="dialog" aria-modal="true" aria-label={title}>
    <h2>{title}</h2>
    {@render children()}
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; background: rgba(6, 8, 10, 0.74); backdrop-filter: blur(0.6rem); }
  .dialog { width: 62rem; max-height: 90vh; overflow: auto; display: grid; gap: 1.8rem; padding: 3rem 3.4rem; border-radius: 2rem; background: var(--surface); box-shadow: 0 3rem 8rem rgba(0, 0, 0, 0.6); scrollbar-width: none; }
  .wide { width: 80rem; }
</style>
