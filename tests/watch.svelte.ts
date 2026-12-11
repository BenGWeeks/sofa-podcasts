/** A value read the way a component reads it (in an effect), for tests of what is reactive. */
import { flushSync } from 'svelte';

export function watch<T>(read: () => T): { readonly value: T; stop: () => void } {
  let value = $state.raw<T>(undefined as T);
  const stop = $effect.root(() => { $effect(() => { value = read(); }); });
  flushSync();
  return { get value() { flushSync(); return value; }, stop };
}
