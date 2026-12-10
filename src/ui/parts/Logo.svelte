<script lang="ts">
  /** The app's own mark (a sofa sending out sound waves) and wordmark, with the KnowAll AI credit. */
  let { size = '4.2rem', credit = true }: { size?: string; credit?: boolean } = $props();
</script>

<span class="logo">
  <svg viewBox="0 0 512 512" style:width={size} style:height={size} aria-hidden="true">
    <defs>
      <linearGradient id="logo-bg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="var(--panel-lo)" />
        <stop offset="1" stop-color="var(--charcoal)" />
      </linearGradient>
    </defs>
    <rect width="512" height="512" rx="112" fill="url(#logo-bg)" stroke="var(--line)" stroke-width="8" />
    <g fill="var(--lime)">
      <path d="M120 246a36 36 0 0 1 36 36v18h200v-18a36 36 0 0 1 72 0v64a22 22 0 0 1-22 22H106a22 22 0 0 1-22-22v-64a36 36 0 0 1 36-36z" />
      <rect x="118" y="348" width="30" height="36" rx="10" />
      <rect x="364" y="348" width="30" height="36" rx="10" />
      <rect x="168" y="236" width="176" height="52" rx="26" />
    </g>
    <path fill="none" stroke="var(--lime)" stroke-width="30" stroke-linecap="round" d="M165.9 220.9A110 110 0 0 1 346.1 220.9M125.8 174.7A170 170 0 0 1 386.2 174.7" />
  </svg>
  <span class="text">
    <span class="word"><b>Sofa</b> Podcasts</span>
    {#if credit}<span class="by">by <img src="/brand/knowall-robot.png" alt="" /> KnowAll AI</span>{/if}
  </span>
</span>

<style>
  .logo { display: inline-flex; align-items: center; gap: 1.1rem; }
  .text { display: grid; gap: 0.1rem; }
  .word { font-family: var(--display); font-size: 2.2rem; font-weight: 800; letter-spacing: -0.02em; line-height: 1.05; white-space: nowrap; }
  .word b { font-weight: 800; color: var(--lime); }
  .by { display: inline-flex; align-items: center; gap: 0.45rem; font-size: var(--text-min); font-weight: 600; color: var(--muted); white-space: nowrap; line-height: 1.2; }
  .by img { height: 1.35rem; width: auto; }
</style>
