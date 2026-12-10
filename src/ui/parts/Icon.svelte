<script lang="ts">
  /** Line icons on a 24-unit grid, drawn for this app. */
  const PATHS: Record<string, string> = {
    play: 'M8 5.5v13l11-6.5z',
    pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
    back: 'M11 7 6 12l5 5M6 12h12',
    next: 'M6 6l9 6-9 6zM17 6v12',
    // The remote's media keys (as Sofa draws the SofaBaton U1's): filled shapes.
    rew: 'M12 4 2 12l10 8zM22 4 12 12l10 8z',
    ff: 'M2 4 12 12 2 20zM12 4 22 12 12 20z',
    remotePlay: 'M5 2 22 12 5 22z',
    remotePause: 'M6 4h4v16H6zM14 4h4v16h-4z',
    stop: 'M4 4h16v16H4z',
    prev: 'M18 6l-9 6 9 6zM7 6v12',
    chapters: 'M5 6h14M5 12h14M5 18h9',
    transcript: 'M4 6h16v10H9l-5 4zM8 10h8M8 13h5',
    queue: 'M4 6h12M4 11h12M4 16h7M16 15l4 2.5-4 2.5z',
    bolt: 'M13 2 5 14h6l-1 8 8-12h-6z',
    share: 'M12 4v11M7.5 8.5 12 4l4.5 4.5M5 14v5h14v-5',
    speed: 'M5 17a8 8 0 1 1 14 0M12 13l4-4',
    plus: 'M12 5v14M5 12h14',
    check: 'M5 12.5 10 17 19 7',
    up: 'M12 19V5M6 11l6-6 6 6',
    down: 'M12 5v14M6 13l6 6 6-6',
    remove: 'M6 6l12 12M18 6 6 18',
    search: 'M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zM15.5 15.5 20 20',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    refresh: 'M19 8a7.5 7.5 0 1 0 .5 6M19 4v4h-4',
    mic: 'M12 3.5a2.8 2.8 0 0 1 2.8 2.8v5a2.8 2.8 0 0 1-5.6 0v-5A2.8 2.8 0 0 1 12 3.5zM6 11.2a6 6 0 0 0 12 0M12 17.2v3.3M8.8 20.5h6.4',
    settings: 'M10.3 5.6L10.4 2.9L13.6 2.9L13.7 5.6L15.3 6.3L17.3 4.5L19.5 6.7L17.7 8.7L18.4 10.3L21.1 10.4L21.1 13.6L18.4 13.7L17.7 15.3L19.5 17.3L17.3 19.5L15.3 17.7L13.7 18.4L13.6 21.1L10.4 21.1L10.3 18.4L8.7 17.7L6.7 19.5L4.5 17.3L6.3 15.3L5.6 13.7L2.9 13.6L2.9 10.4L5.6 10.3L6.3 8.7L4.5 6.7L6.7 4.5L8.7 6.3zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    stream: 'M3 12h3l3-6 4 12 3-6h5',
    comments: 'M4 5h16v11h-8l-5 4v-4H4zM8 9.5h.01M12 9.5h.01M16 9.5h.01',
  };
  let { name, class: cls = 'icon' }: { name: keyof typeof PATHS | string; class?: string } = $props();
  const FILLED = new Set(['play', 'pause', 'bolt', 'next', 'prev', 'rew', 'ff', 'remotePlay', 'remotePause', 'stop']);
  const filled = $derived(FILLED.has(name));
</script>

<svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
  <path d={PATHS[name] ?? ''} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width={filled ? 0.6 : 2} stroke-linecap="round" stroke-linejoin="round" />
</svg>
