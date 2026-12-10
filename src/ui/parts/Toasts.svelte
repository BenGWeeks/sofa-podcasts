<script lang="ts">
  import { app } from '../../lib/app.svelte.ts';
</script>

<div class="toasts" aria-live="polite">
  {#each app.toasts as toast (toast.id)}
    <div class="toast {toast.tone}">{toast.text}</div>
  {/each}
</div>

<style>
  .toasts { position: fixed; top: 7.5rem; right: 3rem; display: grid; gap: 1rem; z-index: 50; max-width: 40rem; }
  .toast { padding: 1.2rem 1.8rem; border-radius: var(--radius); background: var(--surface-2); box-shadow: 0 1rem 3rem rgba(0, 0, 0, 0.5); border-left: 0.5rem solid var(--muted); }
  .ok { border-left-color: var(--fg); }
  .error { border-left-color: var(--danger); }
</style>
