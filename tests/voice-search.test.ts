// The microphone button, as a remote meets it. The server is a fake: no microphone, no Sofa.
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DictationReply } from '../shared/api.ts';

vi.mock('../src/lib/kv.ts', async (original) => {
  const kv = await original<{ memoryKV: () => unknown }>();
  return { ...kv, idbKV: () => kv.memoryKV() };
});
const { api } = await import('../src/lib/api.ts');
const { app } = await import('../src/lib/app.svelte.ts');
const Search = (await import('../src/ui/screens/Search.svelte')).default;
const ListenDialog = (await import('../src/ui/dialogs/ListenDialog.svelte')).default;

let answer: (reply: DictationReply) => void, fail: (e: Error) => void;
let signals: AbortSignal[];
const mounted: Record<string, unknown>[] = [];
const onText = vi.fn();
const config = { discovery: 'itunes' as const, nostrRelays: [], envWallet: false, mockWallet: false, defaultDailyBudgetSats: 0, version: 't' };

beforeEach(() => {
  vi.restoreAllMocks();
  onText.mockClear();
  signals = [];
  document.body.innerHTML = '';
  app.router.dialogs = [];
  app.toasts = [];
  vi.spyOn(api, 'dictate').mockImplementation((signal) => { signals.push(signal); return new Promise((res, rej) => { answer = res; fail = rej; }); });
  vi.spyOn(app.router, 'closeDialog').mockImplementation(() => { app.router.dialogs = []; });
});
afterEach(() => { for (const c of mounted.splice(0)) void unmount(c); });

const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); flushSync(); };
function key(target: EventTarget, repeat: boolean): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

describe('the microphone button', () => {
  async function search(dictation: boolean) {
    app.config.dictation = !dictation;
    vi.spyOn(api, 'config').mockResolvedValue({ ...config, dictation });
    mounted.push(mount(Search, { target: document.body }));
    await settle();
    return document.querySelector<HTMLButtonElement>('[data-key="search-mic"]');
  }

  it('is there only when Sofa is, and comes first', async () => {
    expect(await search(false)).toBeNull();
    document.body.innerHTML = '';
    const mic = await search(true);
    expect(mic).not.toBeNull();
    expect(document.querySelector('[data-autofocus]')).toBe(mic);
  });

  it('opens one dialog a press, and a held OK does not press it again', async () => {
    const mic = (await search(true))!;
    expect(key(mic, false).defaultPrevented).toBe(false);
    expect(key(mic, true).defaultPrevented).toBe(true);
    mic.click();
    mic.click();
    expect(app.router.dialogs).toHaveLength(1);
  });
});

describe('listening', () => {
  function listen() {
    mounted.push(mount(ListenDialog, { target: document.body, props: { dialog: { kind: 'listen', onText } } }));
    flushSync();
  }

  it('asks once and hands over the words', async () => {
    listen();
    expect(api.dictate).toHaveBeenCalledTimes(1);
    answer({ ok: true, text: 'history of rome' });
    await settle();
    expect(onText).toHaveBeenCalledExactlyOnceWith('history of rome');
    expect(app.toasts).toHaveLength(0);
  });

  it.each([['busy', 'info'], ['rate_limited', 'info'], ['locked', 'info'], ['failed', 'info'], ['invalid', 'error']] as const)('%s is said once, as "%s", and not tried again', async (error, tone) => {
    listen();
    answer({ ok: false, error, message: 'Short words' });
    await settle();
    expect(app.toasts).toMatchObject([{ text: 'Short words', tone }]);
    expect(app.router.closeDialog).toHaveBeenCalled();
    expect(api.dictate).toHaveBeenCalledTimes(1);
    expect(onText).not.toHaveBeenCalled();
  });

  it('stopped with Back or Home in Sofa: closes without a word', async () => {
    listen();
    answer({ ok: false, error: 'cancelled', message: '' });
    await settle();
    expect(app.router.closeDialog).toHaveBeenCalled();
    expect(app.toasts).toHaveLength(0);
  });

  it('closing it stops Sofa, and a late answer is ignored', async () => {
    listen();
    await unmount(mounted.pop()!);
    expect(signals[0]!.aborted).toBe(true);
    answer({ ok: true, text: 'late' });
    await settle();
    expect(onText).not.toHaveBeenCalled();
    expect(app.toasts).toHaveLength(0);
  });

  it('says so if the app’s own server is gone', async () => {
    listen();
    fail(new Error('down'));
    await settle();
    expect(app.toasts).toHaveLength(1);
  });

  it('the OK still held from opening it does not press Cancel; a new press does', () => {
    listen();
    const cancel = document.querySelector('button')!;
    expect(key(cancel, true).defaultPrevented).toBe(true);
    expect(key(cancel, false).defaultPrevented).toBe(false);
  });
});
