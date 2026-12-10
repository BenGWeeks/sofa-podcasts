<script lang="ts">
  /** The app's own mark (a sofa wearing headphones) and wordmark, with the KnowAll AI credit. */
  let { size = '5rem', credit = true }: { size?: string; credit?: boolean } = $props();
</script>

<span class="logo">
  <img class="mark" src="/icon.svg" alt="" style:width={size} style:height={size} />
  <span class="text">
    <span class="word">Sofa Podcasts</span>
    {#if credit}<span class="by">by <img src="/brand/knowall-robot.png" alt="" /> KnowAll AI</span>{/if}
  </span>
</span>

<style>
  .logo { display: inline-flex; align-items: center; gap: 1.1rem; }
  .text { display: grid; gap: 0.1rem; }
  .word { font-family: var(--display); font-size: 2.2rem; font-weight: 800; letter-spacing: -0.02em; line-height: 1.05; white-space: nowrap; }
  .by { display: inline-flex; align-items: center; gap: 0.45rem; font-size: var(--text-min); font-weight: 600; color: var(--muted); white-space: nowrap; line-height: 1.2; }
  .by img { height: 1.35rem; width: auto; }
</style>
