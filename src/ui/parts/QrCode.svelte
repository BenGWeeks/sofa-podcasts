<script lang="ts">
  import qrcode from 'qrcode-generator';
  let { text, size = '28rem' }: { text: string; size?: string } = $props();
  const qr = $derived.by(() => {
    const q = qrcode(0, 'M');
    // Upper case only (a Lightning invoice is sent that way): the denser-packing mode, fewer dots.
    q.addData(text, /^[0-9A-Z $%*+\-./:]+$/.test(text) ? 'Alphanumeric' : 'Byte');
    q.make();
    const n = q.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { n, d };
  });
</script>

<svg viewBox="-2 -2 {qr.n + 4} {qr.n + 4}" style:width={size} style:height={size} role="img" aria-label="QR code">
  <rect x="-2" y="-2" width={qr.n + 4} height={qr.n + 4} fill="#fff" />
  <path d={qr.d} fill="#000" />
</svg>

<style>
  svg { border-radius: 1rem; display: block; }
</style>
