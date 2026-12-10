<script lang="ts">
  /** A remote's key drawn small, a rounded key cap with its label (as Sofa draws the digit keys): which key to press. */
  let { label }: { label: string } = $props();
</script>

<svg class="key-cap" viewBox="0 0 24 24" aria-hidden="true" data-label={label}>
  <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill="none" stroke="currentColor" stroke-width="2" />
  <text x="12" y="12" dy=".36em" text-anchor="middle" fill="currentColor" font-size="14" font-weight="800">{label}</text>
</svg>

<style>
  .key-cap { width: 2.4rem; height: 2.4rem; flex: none; }
  text { font-family: inherit; }
</style>
