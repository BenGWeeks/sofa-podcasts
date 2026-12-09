<script lang="ts">
  import type { Snippet } from 'svelte';
  let { children, columns = 6 }: { children: Snippet; columns?: number } = $props();
</script>

<div class="grid" style:--cols={columns}>{@render children()}</div>

<style>
  .grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 1.6rem 1.4rem; }
</style>
