<script lang="ts">
  /**
   * What people said about an episode on Nostr, read-only. The head (title and status) and each
   * comment take the focus, so Up and Down go through them with the remote. Text is shown as
   * plain text: links are not links. A result arriving later never moves the focus.
   */
  import { accountPicture } from '../../lib/nostr/picture.ts';
  import { tick } from 'svelte';
  import { app } from '../../lib/app.svelte.ts';
  import type { CommentsState } from '../../lib/comments.svelte.ts';
  import type { Episode, Show } from '../../lib/types.ts';
  import { ago } from '../../lib/ago.ts';
  import { sats } from '../actions.ts';
  import { comments } from '../comments.ts';
  import Artwork from './Artwork.svelte';

  /**
   * `focus`: opened to read the comments: the head takes the focus first. `limit`: only the
   * newest few, then "All comments (n)", which shows the rest here (the focus on the first of them).
   */
  let { episode, show, focus = false, limit }: { episode: Episode; show?: Show; focus?: boolean; limit?: number } = $props();
  let all = $state(false);
  let listEl: HTMLElement | undefined = $state();
  let found = $state.raw<CommentsState>({ status: 'off', comments: [] });
  // Held while shown: closing, or another episode, stops a lookup nobody else is showing. The
  // library's latest copy: a feed read since may have turned comments off.
  $effect.pre(() => {
    const latest = app.library.latest(episode);
    const handle = comments.open(latest, app.library.show(latest.showKey) ?? show);
    found = handle.state;
    return handle.release;
  });
  const list = $derived(found.comments);
  const visible = $derived(limit && !all ? list.slice(0, limit) : list);
  async function showAll() {
    const from = visible.length;
    all = true;
    await tick();
    listEl?.querySelector<HTMLElement>(`[data-key="comment-${from}"]`)?.focus();
  }
  /** Comments to show: the full answer, or what came before the wait was over. */
  const shown = $derived(found.status === 'ready' || found.status === 'ready-partial');
  const status = $derived.by(() => {
    switch (found.status) {
      case 'loading': return 'Looking on Nostr…';
      case 'failed': return 'Couldn’t reach Nostr just now.';
      case 'show-off': return 'Comments are off for shows added by address. Turn on in the show’s page.';
      case 'ready': return list.length ? '' : 'No comments yet';
      case 'ready-partial': return 'Some relays didn’t answer in time: there may be more.';
      default: return '';
    }
  });

</script>

{#if found.status === 'unchecked'}
  <!-- A plain line, as for the publisher's no: nothing was asked. -->
  <p class="muted small off" data-key="comments-status" data-status="unchecked">Comments can’t be checked: this show’s feed is too large to read whole.</p>
{:else if found.status === 'publisher-off'}
  <!-- Nothing to read or go through: a plain line, not a stop for the remote. -->
  <p class="muted small off" data-key="comments-status" data-status="publisher-off">The publisher has turned comments off for this episode.</p>
{:else if found.status !== 'off' && found.status !== 'unavailable'}
  <section class="comments" aria-label="Comments from Nostr">
    <!-- The head is read, not pressed: it takes the focus so the remote can land on it. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="head" data-focusable data-key="comments-head" data-autofocus={focus ? '' : undefined} tabindex="0" role="group" aria-label={status ? `Comments: ${status}` : `Comments: ${list.length}`}>
      <h3>Comments{#if shown && list.length}<span class="pill count" data-key="comments-count">{list.length}{list.length >= 50 ? '+' : ''}</span>{/if}</h3>
      {#if status}<p class="muted small" data-key="comments-status" data-status={found.status}>{status}</p>{/if}
    </div>
    {#if shown && list.length}
      <ol bind:this={listEl}>
        {#each visible as c, i (c.id)}
          <!-- A comment is read, not pressed: it takes the focus so the remote can go through them. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <li class="comment" data-focusable data-key="comment-{i}" tabindex="0">
            <div class="avatar"><Artwork src={accountPicture(c.author.picture)} title={c.author.name} /></div>
            <div class="body">
              <p class="who"><span class="name">{c.author.name}</span><span class="muted small">{ago(c.createdAt)}</span>{#if c.sats}<span class="pill boost">⚡ {sats(c.sats)}</span>{/if}</p>
              {#if c.text}<p class="text">{c.text}</p>{/if}
            </div>
          </li>
        {/each}
      </ol>
      {#if visible.length < list.length}
        <button class="btn all" data-focusable data-key="comments-all" onclick={showAll}>All comments ({list.length}{list.length >= 50 ? '+' : ''})</button>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .comments { display: grid; gap: 1rem; }
  .all { justify-self: start; }
  .off { padding: 0 0.2rem; }
  .head { display: grid; gap: 0.4rem; padding: 0.6rem 1rem; margin: 0 -1rem; border-radius: var(--radius); }
  .head:focus { background: var(--surface-2); }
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
