import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Keyboard from '../src/ui/parts/Keyboard.svelte';

describe('typing into the on-screen keyboard (Sofa’s keyboard sends real keys, then Enter)', () => {
  const onsubmit = vi.fn();
  let component: Record<string, unknown>;
  const press = (key: string) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(e);
    flushSync();
    return e;
  };
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '<div data-focus-scope></div>';
    component = mount(Keyboard, { target: document.querySelector('div')!, props: { onsubmit } });
    flushSync();
    document.querySelector<HTMLElement>('[data-key="kb-1-0"]')!.focus();
  });
  afterEach(() => unmount(component));

  it('Enter after typed characters searches, and does not press the highlighted key', () => {
    for (const c of 'a b') press(c);
    expect(press('Enter').defaultPrevented).toBe(true); // so the button gets no click
    expect(onsubmit).toHaveBeenCalledExactlyOnceWith('a b');
  });

  it('with the remote, Enter is OK on the highlighted key', () => {
    expect(press('Enter').defaultPrevented).toBe(false);
    press('a');
    press('ArrowDown');
    expect(press('Enter').defaultPrevented).toBe(false);
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it('what cannot be seen is not typed or pasted', () => {
    const paste = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: { getData: () => ' rome\n\tand\u0000greece\u001b ' } });
    for (const c of ['a', '\u0008', '\u001b', 'b', ' ']) press(c);
    window.dispatchEvent(paste);
    press('Enter');
    expect(onsubmit).toHaveBeenCalledExactlyOnceWith('ab rome and greece ');
  });

  it('leaves the keys to a dialog on top', () => {
    document.body.insertAdjacentHTML('beforeend', '<div data-focus-scope></div>');
    expect(press('a').defaultPrevented).toBe(false);
  });
});
