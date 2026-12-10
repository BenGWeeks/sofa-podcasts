<script lang="ts">
  /**
   * What people said about an episode on Nostr, read-only. Each comment is a focusable row, so
   * Up and Down go through them with the remote. Text is shown as plain text: links are not links.
   */
  import { tick } from 'svelte';
  import { focusEl } from '../../lib/nav/focus.ts';
  import type { Episode, Show } from '../../lib/types.ts';
  import { sats } from '../actions.ts';
  import { comments } from '../comments.ts';
  import Artwork from './Artwork.svelte';

  /** `focus`: opened to read the comments: the first one takes the focus as soon as it is there. */
  let { episode, show, focus = false }: { episode: Episode; show?: Show; focus?: boolean } = $props();
  const found = $derived(comments.for(episode, show));
  const list = $derived(found.comments);
  let rows: HTMLElement | undefined = $state();
  let focused = false;

  $effect(() => {
    if (!focus || focused || !list.length || !rows) return;
    focused = true;
    void tick().then(() => focusEl(rows?.querySelector<HTMLElement>('[data-focusable]')));
  });

  function ago(seconds: number, now = Date.now() / 1000): string {
    const s = Math.max(0, now - seconds);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} d ago`;
    const d = new Date(seconds * 1000);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
  }
</script>

{#if found.status !== 'off' && found.status !== 'unavailable'}
  <section class="comments" aria-label="Comments from Nostr">
    <h3>Comments{#if found.status === 'ready'}<span class="pill count" data-key="comments-count">{list.length}{list.length >= 50 ? '+' : ''}</span>{/if}</h3>
    {#if found.status === 'loading'}
      <p class="muted small">Looking on Nostr…</p>
    {:else if found.status === 'failed'}
      <p class="muted small" data-key="comments-failed">Couldn’t reach Nostr just now.</p>
    {:else if !list.length}
      <p class="muted small" data-key="comments-none">No comments yet</p>
    {:else}
      <ol bind:this={rows}>
        {#each list as c, i (c.id)}
          <!-- A comment is read, not pressed: it takes the focus so the remote can go through them. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <li class="comment" data-focusable data-key="comment-{i}" tabindex="0">
            <div class="avatar"><Artwork src={c.author.picture} title={c.author.name} /></div>
            <div class="body">
              <p class="who"><span class="name">{c.author.name}</span><span class="muted small">{ago(c.createdAt)}</span>{#if c.sats}<span class="pill boost">⚡ {sats(c.sats)}</span>{/if}</p>
              {#if c.text}<p class="text">{c.text}</p>{/if}
            </div>
          </li>
        {/each}
      </ol>
    {/if}
  </section>
{/if}

<style>
  .comments { display: grid; gap: 1rem; }
  h3 { display: flex; align-items: center; gap: 1rem; font-size: 1.9rem; }
  .count { font-weight: 650; }
  ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.8rem; }
  .comment { display: grid; grid-template-columns: 4.8rem 1fr; gap: 1.4rem; align-items: start; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--bg); }
  .comment:focus { background: var(--surface-2); }
  .avatar :global(.art) { border-radius: 50%; }
  .avatar :global(.ph span) { font-size: 1.8rem; }
  .body { min-width: 0; display: grid; gap: 0.4rem; }
  .who { display: flex; align-items: baseline; gap: 1rem; flex-wrap: wrap; }
  .name { font-weight: 700; font-size: 1.5rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }
  .boost { color: var(--fg); background: var(--surface-3); }
  .text { white-space: pre-line; overflow-wrap: anywhere; color: var(--muted); font-size: 1.5rem; line-height: 1.4; }
  .comment:focus .text { color: var(--fg); }
</style>
