<script lang="ts">
  /** The Up next queue: play, reorder, remove. The first few, then the rest on request. */
  import { tick, untrack } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import { formatDuration } from '../../lib/library/core.ts';
  import { focusEl } from '../../lib/nav/focus.ts';
  import { playEpisode } from '../actions.ts';
  import Artwork from './Artwork.svelte';
  import Icon from './Icon.svelte';
  const lib = app.library;
  const FIRST = 4;
  const entry = untrack(() => app.router.current);
  let all = $state(untrack(() => entry.kept) === 'all');
  let list: HTMLElement | undefined = $state();
  const shown = $derived(all ? lib.queue : lib.queue.slice(0, FIRST));

  /** The buttons move or go with their episode: keep the focus on the list. */
  async function focusRow(i: number, button: string) {
    await tick();
    const row = list?.children[Math.min(i, shown.length - 1)];
    const buttons = Array.from(row?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    focusEl(buttons.find((b) => b.dataset.key?.startsWith(button)) ?? buttons[0] ?? document.querySelector<HTMLElement>('main [data-focusable]'));
  }
  function move(id: string, i: number, delta: -1 | 1) {
    lib.moveInQueue(id, delta);
    void focusRow(i + delta, delta < 0 ? 'q-up-' : 'q-down-');
  }
  function remove(id: string, i: number) {
    lib.removeFromQueue(id);
    void focusRow(i, 'q-rm-');
  }
</script>

<div class="section">
  <div class="row head"><h2>Up next</h2>{#if lib.queue.length}<span class="muted">{lib.queue.length} episode{lib.queue.length === 1 ? '' : 's'}</span>{/if}</div>
  {#if lib.queue.length}
    <div class="list" bind:this={list}>
      {#each shown as episode, i (episode.id)}
        <div class="item">
          <span class="n">{i + 1}</span>
          <div class="art"><Artwork src={episode.image} title={episode.title} /></div>
          <div class="text">
            <div class="small muted">{[lib.show(episode.showKey)?.title, formatDuration(episode.duration)].filter(Boolean).join(' · ')}</div>
            <div class="title clamp2">{episode.title}</div>
          </div>
          <div class="row" data-focus-row>
            <button class="btn primary" data-focusable data-autofocus={i === 0 ? '' : undefined} data-key="q-play-{episode.id}" onclick={() => playEpisode(episode)}><Icon name="play" />Play</button>
            <button class="btn" data-focusable data-key="q-up-{episode.id}" disabled={i === 0} onclick={() => move(episode.id, i, -1)} aria-label="Move up"><Icon name="up" /></button>
            <button class="btn" data-focusable data-key="q-down-{episode.id}" disabled={i === shown.length - 1} onclick={() => move(episode.id, i, 1)} aria-label="Move down"><Icon name="down" /></button>
            <button class="btn" data-focusable data-key="q-rm-{episode.id}" onclick={() => remove(episode.id, i)}><Icon name="remove" />Remove</button>
          </div>
        </div>
      {/each}
    </div>
    {#if !all && lib.queue.length > FIRST}
      <button class="btn more" data-focusable data-key="q-all" onclick={() => { all = true; entry.kept = 'all'; void focusRow(FIRST, 'q-play-'); }}>Show all {lib.queue.length}</button>
    {/if}
  {:else}
    <p class="muted">Nothing queued. Choose “Up next” on any episode, and it plays after the one you’re on.</p>
  {/if}
</div>

<style>
  .head { gap: 1.6rem; margin-bottom: 1.2rem; }
  .list { display: grid; gap: 1rem; }
  .item { display: grid; grid-template-columns: 3rem 7rem 1fr auto; gap: 1.8rem; align-items: center; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--surface); }
  .item:focus-within { background: var(--surface-2); }
  .item:focus-within .btn:not(:focus) { background: var(--surface-3); }
  .btn:disabled { opacity: 0.4; }
  .n { font-family: var(--display); font-size: 2.2rem; color: var(--muted); text-align: center; }
  .title { font-weight: 650; font-size: 1.8rem; }
  .text { min-width: 0; }
  .more { margin-top: 1.4rem; }
</style>
