<script lang="ts">
  /** Podcast artwork, or a warm placeholder with the title's initials if there is none. */
  let { src = '', title = '', rounded = true }: { src?: string; title?: string; rounded?: boolean } = $props();
  let failed = $state(false);
  $effect(() => { void src; failed = false; });
  const initials = $derived(title.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join(''));
  const hue = $derived([...title].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 20));
</script>

<div class="art" class:rounded>
  {#if src && !failed}
    <img {src} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror={() => (failed = true)} />
  {:else}
    <div class="ph" style:--h={hue}><span>{initials}</span></div>
  {/if}
</div>

<style>
  .art { width: 100%; aspect-ratio: 1; overflow: hidden; background: var(--surface-2); }
  .rounded { border-radius: var(--radius); }
  img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .ph { width: 100%; height: 100%; display: grid; place-items: center; background: linear-gradient(140deg, hsl(var(--h) 45% 30%), hsl(calc(var(--h) + 40) 40% 16%)); }
  .ph span { font-family: var(--serif); font-size: 3rem; color: rgba(255, 255, 255, 0.8); }
</style>
