<script lang="ts">
  /**
   * A signer's approval page (nsec.app and the like: its auth_url, already checked to be https),
   * as a QR code to open on the phone, with what to do. Shown in whichever dialog is on top.
   */
  import QrCode from './QrCode.svelte';
  let { url, size = '24rem' }: { url: string; size?: string } = $props();
  const host = $derived(new URL(url).host);
</script>

<div class="approval" data-key="pair-approve">
  <QrCode text={url} {size} />
  <div class="side">
    <p><strong>Approve on your phone</strong></p>
    <p class="muted">Your signer asks you to approve Sofa Podcasts on its page: scan this code to open it, then approve.</p>
    <p class="muted small"><bdi>{host}</bdi></p>
  </div>
</div>

<style>
  .approval { display: grid; grid-template-columns: auto 1fr; gap: 3rem; align-items: center; }
  .side { display: grid; gap: 1.2rem; }
</style>
