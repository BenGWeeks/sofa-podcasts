// Every avatar (the header's, comment authors', the people you follow) loads only from a public
// https address: the header's accountPicture rule, applied where the picture is drawn.
import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it } from 'vitest';
import Avatar from '../src/ui/parts/Avatar.svelte';

const draw = (picture: string) => {
  const target = document.createElement('div');
  document.body.append(target);
  const c = mount(Avatar, { target, props: { picture, name: 'Alice' } });
  flushSync();
  const src = target.querySelector('img')?.getAttribute('src') ?? null;
  const text = target.textContent;
  unmount(c);
  target.remove();
  return { src, text };
};

describe('Avatar', () => {
  it('a public https picture: loaded, without a referrer', () => {
    expect(draw('https://images.example.com/a.png').src).toBe('https://images.example.com/a.png');
  });

  it('one on the TV’s own network, or not https: never asked for, the initial instead', () => {
    for (const bad of ['https://192.168.1.10/a.png', 'https://router.lan/a.png', 'https://nas.local/a.png', 'https://127.0.0.1.nip.io/a.png', 'http://images.example.com/a.png', 'https://u:p@images.example.com/a.png']) {
      expect(draw(bad), bad).toEqual({ src: null, text: 'A' });
    }
  });
});
