<script lang="ts">
  /**
   * The skip symbol: an open ring with an arrowhead at its gap and the number of seconds inside,
   * drawn from the same constant the button skips by. Back turns anticlockwise (arrowhead
   * top-left), forward clockwise (top-right, the mirror image; the number is not mirrored).
   */
  let { dir, seconds, size = '3rem' }: { dir: 'back' | 'forward'; seconds: number; size?: string } = $props();
</script>

<svg class="skip" style:width={size} style:height={size} viewBox="0 0 48 48" aria-hidden="true" data-dir={dir}>
  <g transform={dir === 'forward' ? 'matrix(-1 0 0 1 48 0)' : undefined}>
    <!-- From ten o'clock down and round to twelve, leaving the gap top-left; the head points into it. -->
    <path d="M9.3 17.5A17 17 0 1 0 24 9" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" />
    <path d="M25.5 2.8v12.4L16 9z" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
  </g>
  <text x="24" y="26.8" text-anchor="middle" dominant-baseline="central" font-size={seconds >= 100 ? 12 : 16.5} font-weight="800" fill="currentColor">{seconds}</text>
</svg>

<style>
  .skip { flex: none; overflow: visible; }
  text { font-family: inherit; letter-spacing: -0.03em; }
</style>
