<script lang="ts">
  import Artwork from './Artwork.svelte';
  let { title, subtitle = '', image = '', key, onclick, badge = '', autofocus = false }: { title: string; subtitle?: string; image?: string; key: string; onclick: () => void; badge?: string; autofocus?: boolean } = $props();
</script>

<button class="tile" data-focusable data-key={key} data-autofocus={autofocus ? '' : undefined} {onclick}>
  <Artwork src={image} {title} />
  <span class="t clamp2">{title}</span>
  {#if subtitle}<span class="s">{subtitle}</span>{/if}
  {#if badge}<span class="pill v4v badge">{badge}</span>{/if}
</button>

<style>
  .tile { display: grid; gap: 0.7rem; align-content: start; padding: 0.8rem; border-radius: calc(var(--radius) + 0.6rem); position: relative; }
  .tile:focus { transform: scale(1.05); background: var(--surface); }
  .t { font-weight: 650; font-size: 1.6rem; line-height: 1.2; }
  .s { color: var(--muted); font-size: var(--text-min); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { position: absolute; top: 1.4rem; right: 1.4rem; }
</style>
