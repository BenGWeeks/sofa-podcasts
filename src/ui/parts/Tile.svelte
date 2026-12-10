<script lang="ts">
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';
  /** `value`: the directory says the show can be tipped over Lightning (a small bolt). */
  let { title, subtitle = '', image = '', key, onclick, badge = '', value = false, autofocus = false }: { title: string; subtitle?: string; image?: string; key: string; onclick: () => void; badge?: string; value?: boolean; autofocus?: boolean } = $props();
</script>

<button class="tile" data-focusable data-key={key} data-autofocus={autofocus ? '' : undefined} {onclick}>
  <Artwork src={image} {title} rounded={false} />
  <span class="t clamp2">{title}</span>
  {#if subtitle}<span class="s">{subtitle}</span>{/if}
  {#if badge || value}
    <span class="pill badge">{badge}{#if value}<span class="bolt" title="Lightning: can be tipped" data-value><Icon name="bolt" class="bolt-icon" /></span>{/if}</span>
  {/if}
</button>

<style>
  .tile { display: flex; flex-direction: column; gap: 0.5rem; padding-bottom: 1rem; border-radius: var(--radius); background: var(--surface); overflow: hidden; position: relative; }
  .tile:focus { transform: scale(var(--focus-scale)); }
  .t, .s { margin: 0 1rem; }
  .t { margin-top: 0.4rem; font-weight: 650; font-size: 1.6rem; line-height: 1.2; }
  .s { color: var(--muted); font-size: var(--text-min); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { position: absolute; top: 0.8rem; right: 0.8rem; display: flex; align-items: center; gap: 0.4rem; background: var(--charcoal); }
  .bolt { display: flex; color: var(--bolt); }
  .bolt :global(.bolt-icon) { width: 1.5rem; height: 1.5rem; }
</style>
