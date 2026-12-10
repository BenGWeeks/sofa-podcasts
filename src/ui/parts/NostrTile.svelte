<script lang="ts">
  /**
   * An episode from Home's rows from Nostr: the show's artwork, the episode, and how many notes
   * about it; or (`person`) who wrote the newest, with their picture. All plain text.
   */
  import type { NostrEpisode } from '../../lib/nostr-home.svelte.ts';
  import Artwork from './Artwork.svelte';
  import Avatar from './Avatar.svelte';
  let { episode, key, person = false, onclick }: { episode: NostrEpisode; key: string; person?: boolean; onclick: () => void } = $props();
  const who = $derived(episode.people[0]);
  const notes = $derived(`${episode.count} comment${episode.count === 1 ? '' : 's'}`);
</script>

<button class="tile" data-focusable data-key={key} {onclick}>
  <Artwork src={episode.image} title={episode.showTitle} rounded={false} />
  {#if person && who}
    <span class="who"><Avatar picture={who.author.picture} name={who.author.name} size="2.8rem" /><span class="name"><bdi>{who.author.name}</bdi></span></span>
  {/if}
  <span class="t clamp2"><bdi>{episode.title}</bdi></span>
  <span class="s"><bdi>{person ? episode.showTitle : notes}</bdi></span>
</button>

<style>
  .tile { display: flex; flex-direction: column; gap: 0.5rem; padding-bottom: 1rem; border-radius: var(--radius); background: var(--surface); overflow: hidden; position: relative; }
  .tile:focus { transform: scale(var(--focus-scale)); }
  .who, .t, .s { margin: 0 1rem; }
  .who { display: flex; align-items: center; gap: 0.8rem; margin-top: 0.6rem; min-width: 0; }
  .name { font-weight: 700; font-size: var(--text-min); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .t { margin-top: 0.4rem; font-weight: 650; font-size: 1.6rem; line-height: 1.2; }
  .s { color: var(--muted); font-size: var(--text-min); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
