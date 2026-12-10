<script lang="ts">
  import { withModifier } from '../../lib/nav/keys.ts';
  import Icon from './Icon.svelte';
  /**
   * On-screen keyboard for the remote: arrows and OK. A real keyboard works too (typing, Delete,
   * paste), for long strings such as a wallet connection. With `secret`, the text is shown
   * masked and is never logged.
   *
   * Sofa's own on-screen keyboard types into this one with real key presses, then Enter. So after
   * typed characters Enter means "done", not "press the highlighted key"; moving with the arrows
   * makes it OK again.
   */
  let {
    value = $bindable(''),
    submitLabel = 'Done',
    secret = false,
    onsubmit,
    keyPrefix = 'kb',
    autofocus = true,
    onmic,
    leaves,
  }: {
    value?: string; submitLabel?: string; secret?: boolean; onsubmit: (value: string) => void; keyPrefix?: string; autofocus?: boolean;
    /** Shows a microphone button beside the text. */ onmic?: () => void;
    /** Keys it leaves to the rest of the app while the focus is outside it (Search: the 0 key, for Now Playing). */ leaves?: (e: KeyboardEvent) => boolean;
  } = $props();

  let page = $state<'abc' | 'sym'>('abc');
  let shift = $state(false);

  const letters = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm-.'];
  const symbols = ['1234567890', '@:/?=&+_#%', '!\'"()*~,;$', '<>[]{}|\\^`'];
  const rows = $derived((page === 'abc' ? letters : symbols).map((r) => [...r].map((c) => (shift && page === 'abc' ? c.toUpperCase() : c))));

  function type(raw: string) {
    // Pasted line breaks and the like would be invisible in the box.
    const text = raw.replace(/\p{Cc}+/gu, ' ');
    value = (value + text).slice(0, 4096);
    if (shift && page === 'abc') shift = false;
  }
  const del = () => { value = value.slice(0, -1); };

  /** Characters came from a keyboard since the last arrow: Enter belongs to them. */
  let typing = false;
  let root: HTMLElement;

  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (withModifier(e)) return;
      // A dialog opened over this keyboard takes the keys.
      const scopes = document.querySelectorAll('[data-focus-scope]');
      if (!scopes[scopes.length - 1]?.contains(root)) return;
      if (leaves?.(e) && !root.contains(document.activeElement)) return;
      if (e.key.startsWith('Arrow')) { typing = false; return; }
      if (e.key === 'Enter' && typing) {
        e.preventDefault();
        e.stopPropagation();
        typing = false;
        if (!e.repeat) onsubmit(value);
        return;
      }
      if (e.key === 'Backspace') { e.preventDefault(); typing = true; del(); return; }
      if (e.key.length === 1 && !/\p{Cc}/u.test(e.key)) {
        e.preventDefault();
        typing = true;
        type(e.key);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.key === ' ') e.preventDefault(); };
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (text) { e.preventDefault(); typing = true; type(text.trim()); }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('paste', onPaste);
    };
  });

  const shown = $derived(secret ? (value.length > 8 ? `${'•'.repeat(Math.min(24, value.length - 4))}${value.slice(-4)}` : '•'.repeat(value.length)) : value);
</script>

<div class="kb" bind:this={root}>
  <div class="top">
    {#if onmic}
      <!-- One request a press: a held OK repeats the key, and that must not ask again. -->
      <button class="mic" data-focusable data-autofocus={autofocus ? '' : undefined} data-key="{keyPrefix}-mic" onclick={onmic} onkeydown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }} aria-label="Search by voice"><Icon name="mic" /></button>
    {/if}
    <div class="field" aria-live="polite">{#if !value && onmic}<span class="muted hintline">Say it, or type it</span>{/if}{shown}<span class="caret"></span></div>
  </div>
  {#each rows as row, r (r)}
    <div class="keys">
      {#each row as key, i (i)}
        <button class="key" data-focusable data-key="{keyPrefix}-{r}-{i}" data-autofocus={autofocus && r === 1 && i === 0 ? '' : undefined} onclick={() => type(key)}>{key}</button>
      {/each}
    </div>
  {/each}
  <div class="keys bottom">
    <button class="key wide" data-focusable onclick={() => (shift = !shift)} disabled={page !== 'abc'} class:on={shift}>Shift</button>
    <button class="key wide" data-focusable onclick={() => (page = page === 'abc' ? 'sym' : 'abc')}>{page === 'abc' ? '#+=' : 'abc'}</button>
    <button class="key space" data-focusable onclick={() => type(' ')}>Space</button>
    <button class="key wide" data-focusable onclick={del}>Delete</button>
    <button class="key wide" data-focusable onclick={() => (value = '')}>Clear</button>
    <button class="key go" data-focusable data-key="{keyPrefix}-submit" onclick={() => onsubmit(value)}>{submitLabel}</button>
  </div>
  <p class="small muted hint">A keyboard plugged into the TV works too, and so does paste.</p>
</div>

<style>
  .kb { display: grid; gap: 0.8rem; }
  .top { display: flex; gap: 1.2rem; align-items: center; margin-bottom: 0.4rem; }
  .mic { width: 6.6rem; height: 6.6rem; flex: none; display: grid; place-items: center; border-radius: 50%; background: var(--surface-2); }
  .mic :global(.icon) { width: 3.4rem; height: 3.4rem; }
  .hintline { font-size: 1.6rem; margin-right: 0.4rem; }
  .field { flex: 1; min-width: 0; min-height: 5rem; padding: 1rem 1.6rem; border-radius: var(--radius); background: var(--surface); font-size: 2.2rem; overflow-wrap: anywhere; user-select: text; }
  .caret { display: inline-block; width: 0.2rem; height: 2.4rem; margin-left: 0.2rem; vertical-align: -0.3rem; background: var(--fg); animation: blink 1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .keys { display: flex; gap: 0.6rem; }
  .key { flex: 1; min-height: 4.4rem; border-radius: 0.8rem; background: var(--surface-2); font-size: 1.8rem; font-weight: 600; text-align: center; }
  .key:disabled { opacity: 0.4; }
  .key.on { background: var(--fg); color: var(--bg); }
  .bottom .key { font-size: 1.5rem; }
  .wide { flex: 1.4; }
  .space { flex: 3; }
  .go { flex: 2; background: var(--surface-3); font-weight: 800; }
  .hint { margin-top: 0.4rem; }
</style>
