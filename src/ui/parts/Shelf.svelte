<script lang="ts">
  import type { Snippet } from 'svelte';
  let { children }: { children: Snippet } = $props();
</script>

<!-- One row that scrolls sideways, out to the screen's edges. The padding leaves room for the focus ring. -->
<div class="shelf" data-focus-row>{@render children()}</div>

<style>
  .shelf { display: flex; gap: 1.6rem; overflow-x: auto; overflow-y: hidden; padding: 1rem 4rem 1.2rem; margin: -1rem -4rem -0.4rem; scrollbar-width: none; }
  .shelf > :global(*) { width: 17.5rem; flex: none; }
</style>
