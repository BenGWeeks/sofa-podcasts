import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryKV } from '../src/lib/kv.ts';
import { Library } from '../src/lib/library/library.svelte.ts';
import { Player } from '../src/lib/player/player.svelte.ts';
import type { Episode } from '../src/lib/types.ts';

/** A media element that loads, fails and advances only when told to, as a browser's does. */
class FakeMedia extends EventTarget {
  #src = '';
  currentTime = 0;
  duration = NaN;
  paused = true;
  error: { code: number } | null = null;
  preload = '';
  playbackRate = 1;
  defaultPlaybackRate = 1;
  loads: string[] = [];
  plays = 0;
  get src() { return this.#src; }
  set src(v: string) { this.#src = v; this.loads.push(v); this.#reset(); }
  #reset() { this.currentTime = 0; this.duration = NaN; this.error = null; this.playbackRate = this.defaultPlaybackRate; }
  async play() { this.plays++; this.paused = false; if (this.error) throw new DOMException('no', 'NotSupportedError'); this.fire('play'); }
  pause() { if (this.paused) return; this.paused = true; this.fire('pause'); }
  load() { this.#reset(); }
  removeAttribute() { this.#src = ''; }
  fire(type: string) { this.dispatchEvent(new Event(type)); }
  loaded(duration = 3600) { this.duration = duration; this.fire('durationchange'); this.fire('loadedmetadata'); this.fire('playing'); }
  at(seconds: number) { this.currentTime = seconds; this.fire('timeupdate'); }
  fail() { this.error = { code: 2 }; this.fire('error'); }
}

const episode = (id: string): Episode => ({ id, showKey: 's', guid: id, title: id, description: '', pubDate: 0, duration: 3600, enclosure: { url: `https://example.com/${id}.mp3`, type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false });
const half = { position: 1800, duration: 3600, played: false, updatedAt: 1 };

let media: FakeMedia, library: Library, player: Player;
const session = { metadata: null as unknown, playbackState: 'none', setActionHandler: () => undefined, setPositionState: () => undefined };
function fresh() {
  media = new FakeMedia();
  player = new Player(library);
  player.attach(media as unknown as HTMLMediaElement);
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('MediaMetadata', class { constructor(init: object) { Object.assign(this, init); } });
  Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true });
  library = new Library(memoryKV());
  fresh();
});

describe('where you left off', () => {
  it('resumes there once the audio has loaded', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    expect(player.position).toBe(1797);
    media.at(0); // browsers report 0 while loading
    expect(player.position).toBe(1797);
    media.loaded();
    expect(media.currentTime).toBe(1797);
  });

  it.each(['switch', 'stop', 'pause', 'fail'])('is not lost if it never loads (%s)', async (how) => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    if (how === 'switch') await player.play(episode('b'));
    if (how === 'stop') player.stop();
    if (how === 'pause') player.pause();
    if (how === 'fail') media.fail();
    expect(library.progress.a!.position).toBe(1800);
  });

  it('an episode that never loaded does not move the next one', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    await player.play(episode('b'));
    media.loaded();
    expect(media.currentTime).toBe(0);
  });

  it('skipping while it loads moves the starting place', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    player.skip(30);
    media.loaded();
    expect(media.currentTime).toBe(1827);
  });

  it('a finished episode heard again resumes too', async () => {
    await player.play(episode('a'));
    media.loaded();
    media.at(3600);
    media.fire('ended');
    await vi.waitFor(() => expect(player.episode).toBeNull());
    await new Promise((r) => setTimeout(r, 0));
    await player.play(episode('a'));
    expect(player.position).toBe(0);
    media.loaded();
    media.at(600);
    player.stop();
    expect(library.progress.a!.played).toBe(true);
    await player.play(episode('a'));
    expect(player.position).toBe(597);
  });
});

describe('when an episode cannot be played', () => {
  it('says so, tells Sofa it is not playing, and Play loads it again at the same place', async () => {
    await player.play(episode('a'));
    media.loaded();
    media.at(900);
    media.fail();
    expect(player.error).not.toBe('');
    expect(player.playing).toBe(false);
    expect(session.playbackState).toBe('paused');
    expect(library.progress.a!.position).toBe(900);
    player.toggle();
    await Promise.resolve();
    expect(media.loads).toHaveLength(2);
    expect(player.error).toBe('');
    media.loaded();
    expect(media.currentTime).toBe(900);
    expect(player.playing).toBe(true);
    expect(session.playbackState).toBe('playing');
  });

  it('the next in Up next can be played instead', async () => {
    library.addToQueue(episode('b'));
    await player.play(episode('a'));
    media.fail();
    expect(await player.playNextInQueue()).toBe(true);
    expect(player.episode!.id).toBe('b');
    expect(player.error).toBe('');
  });

  it('stopping clears it, and unloading is not an error', async () => {
    await player.play(episode('a'));
    media.fail();
    player.stop();
    media.fail();
    expect(player.error).toBe('');
    expect(session.playbackState).toBe('none');
  });
});

describe('speed', () => {
  it('is kept across episodes and restarts', async () => {
    player.setRate(1.5);
    fresh();
    expect(player.rate).toBe(1.5);
    await player.play(episode('a'));
    expect(media.playbackRate).toBe(1.5);
    localStorage.setItem('sofa-podcasts:speed', '99');
    fresh();
    expect(player.rate).toBe(1);
  });
});

it('at the end, plays the next in Up next', async () => {
  library.addToQueue(episode('b'));
  await player.play(episode('a'));
  media.loaded();
  media.at(3600);
  media.fire('ended');
  await vi.waitFor(() => expect(player.episode!.id).toBe('b'));
  expect(library.progress.a!.played).toBe(true);
  expect(library.queue).toHaveLength(0);
});
