<script lang="ts">
  import type { Snippet } from 'svelte';
  let { title, children, wide = false }: { title: string; children: Snippet; wide?: boolean } = $props();
</script>

<div class="scrim">
  <div class="dialog" class:wide data-focus-scope role="dialog" aria-modal="true" aria-label={title}>
    <h2>{title}</h2>
    {@render children()}
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; background: rgba(8, 5, 10, 0.72); backdrop-filter: blur(0.6rem); }
  .dialog { width: 62rem; max-height: 90vh; overflow: auto; display: grid; gap: 1.8rem; padding: 3rem 3.4rem; border-radius: 2rem; background: var(--surface); border: 0.1rem solid var(--line); box-shadow: 0 3rem 8rem rgba(0, 0, 0, 0.6); scrollbar-width: none; }
  .wide { width: 80rem; }
</style>
