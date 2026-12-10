// A build with the wallet unlocked and QR boosts still locked off: Settings doesn't speak of QR
// codes, not even in the Remove wallet confirmation.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../shared/features.ts', () => ({ QR_BOOSTS: false, WALLET: true, AUTO_STATUS: false, ZAPS: false }));
vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const STATUS = { configured: true, enabled: false, walletLabel: 'abcd…', keptIn: 'file', dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500, unresolved: [], pairing: false, problem: null };
vi.stubGlobal('fetch', async () => new Response(JSON.stringify(STATUS)));

const { app } = await import('../src/lib/app.svelte.ts');
const Settings = (await import('../src/ui/screens/Settings.svelte')).default;
let component: Record<string, unknown> | null = null;
afterEach(async () => { if (component) await unmount(component); component = null; vi.restoreAllMocks(); });

it('Settings, and its Remove wallet confirmation, say nothing of QR codes', async () => {
  app.wallet = STATUS as never;
  const opened: { body?: string }[] = [];
  vi.spyOn(app.router, 'openDialog').mockImplementation((d) => { opened.push(d as { body?: string }); });
  component = mount(Settings, { target: document.body });
  flushSync();
  await new Promise((r) => setTimeout(r, 20));
  const text = document.body.textContent ?? '';
  expect(text).toContain('Remove wallet');
  expect(text).not.toMatch(/QR code/);
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Remove wallet'))?.click();
  expect(opened.at(-1)?.body).toBeTruthy();
  expect(opened.at(-1)!.body).not.toMatch(/QR code/);
});
