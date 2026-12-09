<script lang="ts">
  let { size = '3.6rem' }: { size?: string } = $props();
</script>

<span class="logo">
  <svg viewBox="0 0 64 64" style:width={size} style:height={size} aria-hidden="true">
    <rect width="64" height="64" rx="16" fill="var(--accent)" />
    <path d="M14 40c0-5 3-8 8-8h20c5 0 8 3 8 8v6H14z" fill="var(--accent-ink)" />
    <path d="M20 30a12 12 0 0 1 24 0M26 30a6 6 0 0 1 12 0" fill="none" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round" />
    <circle cx="32" cy="30" r="2.5" fill="var(--accent-ink)" />
  </svg>
  <span class="word"><b>Sofa</b> Podcasts</span>
</span>

<style>
  .logo { display: inline-flex; align-items: center; gap: 1rem; }
  .word { font-family: var(--serif); font-size: 2.1rem; letter-spacing: -0.01em; white-space: nowrap; }
  .word b { font-weight: 700; color: var(--accent); }
</style>
