<script lang="ts">
  /**
   * A round picture of someone, or their initial if there is none or it won't load. Small, loaded
   * only when shown, and never told where it is shown from.
   */
  let { picture = '', name = '', size = '3.6rem' }: { picture?: string; name?: string; size?: string } = $props();
  let broken = $state('');
</script>

<span class="avatar" style:--size={size} aria-hidden="true">
  {#if picture && broken !== picture}<img src={picture} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror={() => (broken = picture)} />{:else}{[...name][0] ?? ''}{/if}
</span>

<style>
  .avatar { flex: none; width: var(--size); height: var(--size); border-radius: 50%; overflow: hidden; display: grid; place-items: center; background: var(--surface-3); color: var(--fg); font-size: calc(var(--size) * 0.46); font-weight: 800; line-height: 1; text-transform: uppercase; }
  img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
