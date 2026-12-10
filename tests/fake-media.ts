/** A media element that loads, fails and advances only when told to, as a browser's does. */
export class FakeMedia extends EventTarget {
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
  /** Where the player asked it to go, reached. */
  sought() { this.fire('seeked'); }
  fail() { this.error = { code: 2 }; this.fire('error'); }
}
