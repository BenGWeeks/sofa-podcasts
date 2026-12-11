/**
 * Playback: one media element for the whole app (a <video>, which plays audio too), chapters
 * and transcripts for the current episode, and the Media Session API. Media Session is what
 * makes the TV's media keys work and what Sofa's "now playing" reads, through the browser's
 * MPRIS: standard web APIs only.
 */
import { api } from '../api.ts';
import { chapterAt, parseChapters, tocChapters } from '../feed/chapters.ts';
import { cueAt, parseTranscript, pickTranscript } from '../feed/transcript.ts';
import { resumePosition } from '../library/core.ts';
import type { Library } from '../library/library.svelte.ts';
import type { Chapter, Cue, Episode, Show } from '../types.ts';

export const SPEEDS = [0.8, 1, 1.2, 1.5, 1.75, 2];
export const SKIP_BACK = 30;
export const SKIP_FORWARD = 10;

export const SPEED_KEY = 'sofa-podcasts:speed';

/** The speed chosen last time, kept across restarts. */
function savedSpeed(): number {
  try {
    const rate = Number(localStorage.getItem(SPEED_KEY));
    return SPEEDS.includes(rate) ? rate : 1;
  } catch { return 1; }
}

export interface PlayerEvents {
  /** Every few seconds while playing. */
  tick?: (p: Player) => void;
  paused?: (p: Player) => void;
  /** Stopped, finished, or switched to another episode. */
  stopped?: (p: Player, episode: Episode, show: Show | undefined) => void;
}

export class Player {
  episode = $state<Episode | null>(null);
  show = $state<Show | undefined>(undefined);
  playing = $state(false);
  buffering = $state(false);
  position = $state(0);
  duration = $state(0);
  rate = $state(savedSpeed());
  error = $state('');
  chapters = $state<Chapter[]>([]);
  cues = $state<Cue[]>([]);
  transcript = $state<'none' | 'loading' | 'ready' | 'error'>('none');

  chapterIndex = $derived(chapterAt(this.chapters, this.position));
  chapter = $derived(this.chapterIndex >= 0 ? this.chapters[this.chapterIndex] : undefined);
  /** Chapter art if the chapter has some, else the episode's. */
  artwork = $derived(this.chapter?.img || this.episode?.image || this.show?.image || '');
  cueIndex = $derived(cueAt(this.cues, this.position));

  #el: HTMLMediaElement | null = null;
  #library: Library;
  #events: PlayerEvents;
  #lastSave = 0;
  /** The place last saved: a paused episode is only saved again if it has moved. */
  #savedAt = -1;
  /** This episode has really begun to play (and so has left Up next). */
  #begun = false;
  #lastTick = 0;
  #lastToggle = 0;
  #loadId = 0;
  /**
   * Where this episode starts, until the media element has loaded enough to be there. Until
   * then its currentTime is 0 and means nothing: it must not be shown, or saved over the
   * place the listener had reached.
   */
  #startAt: number | null = null;

  constructor(library: Library, events: PlayerEvents = {}) {
    this.#library = library;
    this.#events = events;
    // A read corrected the id of what is playing: hold it by the new id (the audio plays on), so
    // its place is saved there, never again under the old one.
    library.hold(() => this.episode); // corrected even with nothing saved for it yet
    library.whenIdCorrected((oldId, episode) => { if (this.episode?.id === oldId) this.episode = episode; });
  }

  attach(el: HTMLMediaElement): void {
    this.#el = el;
    el.preload = 'auto';
    el.addEventListener('timeupdate', () => this.#onTime());
    el.addEventListener('loadedmetadata', () => {
      const start = this.#startAt;
      this.#startAt = null;
      this.#savedAt = start ?? 0;
      if (start) el.currentTime = start;
    });
    el.addEventListener('durationchange', () => { if (Number.isFinite(el.duration)) this.duration = el.duration; });
    el.addEventListener('play', () => { this.playing = true; this.#setSessionState(); });
    el.addEventListener('playing', () => { this.playing = true; this.buffering = false; this.error = ''; this.#begin(); this.#setSessionState(); });
    el.addEventListener('waiting', () => { this.buffering = true; });
    el.addEventListener('pause', () => {
      this.playing = false;
      this.#save(true);
      this.#setSessionState();
      this.#events.paused?.(this);
    });
    // While paused nothing else may say that the place has changed.
    el.addEventListener('seeked', () => {
      if (!el.paused || !this.episode || this.#startAt !== null || el.error) return;
      this.position = el.currentTime;
      this.#saveMoved();
    });
    el.addEventListener('ratechange', () => { this.rate = el.playbackRate; this.#positionState(); });
    el.addEventListener('ended', () => void this.#onEnded());
    el.addEventListener('error', () => {
      if (!this.episode) return; // unloading
      this.buffering = false;
      this.playing = false;
      this.error = 'This episode could not be played. Press Play to try again.';
      this.#save(true);
      this.#setSessionState();
    });
    this.#mediaSession();
  }

  get element(): HTMLMediaElement | null {
    return this.#el;
  }

  /** Start an episode, from where it was left unless `from` says otherwise. */
  async play(chosen: Episode, show?: Show, from?: number): Promise<void> {
    const el = this.#el;
    if (!el) return;
    const episode = this.#library.latest(chosen);
    if (this.episode?.id === episode.id) {
      if (this.#begun) this.#library.removeFromQueue(episode.id);
      if (from !== undefined) this.seekTo(from);
      await this.resume();
      return;
    }
    if (this.episode) this.#finishCurrent();
    const id = ++this.#loadId;
    this.#begun = false;
    this.#savedAt = -1;
    this.episode = episode;
    this.show = show ?? this.#library.show(episode.showKey);
    this.error = '';
    this.chapters = [];
    this.cues = [];
    this.transcript = 'none';
    this.duration = episode.duration;
    this.position = from ?? resumePosition(this.#library.progress[episode.id]);
    this.#metadata();
    void this.#loadExtras(episode, id);
    await this.#start(el);
  }

  /** Load the current episode into the media element and play it from `position`. */
  async #start(el: HTMLMediaElement): Promise<void> {
    const id = this.#loadId;
    // Trying again: the audio's address may be a new one by now.
    this.episode = this.#library.latest(this.episode!);
    this.error = '';
    this.buffering = true;
    this.#startAt = this.position;
    // Setting defaultPlaybackRate first: loading a source resets the speed to it.
    el.defaultPlaybackRate = this.rate;
    el.src = this.episode.enclosure.url;
    el.playbackRate = this.rate;
    try { await el.play(); } catch (e) {
      // Another episode was chosen meanwhile, or the error event has already said more.
      if (id !== this.#loadId || (e as Error).name === 'AbortError') return;
      this.buffering = false;
      this.error ||= 'Playback did not start. Press OK on Play to try again.';
    }
  }

  async #loadExtras(episode: Episode, id: number): Promise<void> {
    if (episode.chaptersUrl) {
      try {
        const chapters = parseChapters(await api.fetchJson(episode.chaptersUrl), episode.chaptersUrl);
        if (id === this.#loadId) this.chapters = chapters;
      } catch { /* no chapters: fine */ }
    }
    const link = pickTranscript(episode.transcripts, navigator.language);
    if (!link) return;
    if (id === this.#loadId) this.transcript = 'loading';
    try {
      const cues = parseTranscript(await api.fetchText(link.url), link.type);
      if (id !== this.#loadId) return;
      this.cues = cues;
      this.transcript = cues.length ? 'ready' : 'error';
    } catch {
      if (id === this.#loadId) this.transcript = 'error';
    }
  }

  async resume(): Promise<void> {
    const el = this.#el;
    if (!el || !this.episode) return;
    // After a media error the element is dead until its source is set again.
    if (el.error) return this.#start(el);
    try { await el.play(); } catch { /* reported by the error event */ }
  }

  pause(): void {
    this.#el?.pause();
  }

  /** Play/pause, ignoring a second press within 300 ms (a media key can arrive twice). */
  toggle(): void {
    const now = Date.now();
    if (now - this.#lastToggle < 300) return;
    this.#lastToggle = now;
    if (!this.episode) return;
    // After an error the element may still count as playing.
    if (this.error || this.#el?.paused) void this.resume(); else this.pause();
  }

  seekTo(seconds: number): void {
    const el = this.#el;
    if (!el) return;
    const max = Number.isFinite(el.duration) ? el.duration - 1 : this.duration || Infinity;
    const to = Math.max(0, Math.min(seconds, max));
    this.position = to;
    // Still loading, or failed: start there once it plays.
    if (this.#startAt !== null || el.error) { this.#startAt = to; return; }
    el.currentTime = to;
    this.#positionState();
  }

  skip(delta: number): void {
    this.seekTo(this.position + delta);
  }

  setRate(rate: number): void {
    if (!this.#el) return;
    this.#el.playbackRate = rate;
    this.#el.defaultPlaybackRate = rate;
    this.rate = rate;
    try { localStorage.setItem(SPEED_KEY, String(rate)); } catch { /* only remembered until a restart */ }
  }

  cycleRate(): void {
    const i = SPEEDS.indexOf(this.rate);
    this.setRate(SPEEDS[(i + 1) % SPEEDS.length]!);
  }

  /** Next: the next chapter when there are chapters, otherwise the next episode in Up next. */
  async next(): Promise<void> {
    const toc = tocChapters(this.chapters);
    const upcoming = toc.find(({ chapter }) => chapter.startTime > this.position + 1);
    if (upcoming) return this.seekTo(upcoming.chapter.startTime);
    await this.playNextInQueue();
  }

  /** Previous: back to the start of this chapter, or the one before if we are just past its start. */
  previous(): void {
    const toc = tocChapters(this.chapters).map(({ chapter }) => chapter);
    const started = toc.filter((c) => c.startTime <= this.position);
    const current = started.at(-1);
    if (current && this.position - current.startTime > 5) return this.seekTo(current.startTime);
    const before = started.at(-2);
    this.seekTo(before ? before.startTime : 0);
  }

  /** Sound at last: only now does it leave Up next. One that won't load stays there. */
  #begin(): void {
    if (this.#begun || !this.episode) return;
    this.#begun = true;
    this.#library.removeFromQueue(this.episode.id);
  }

  async playNextInQueue(): Promise<boolean> {
    const next = this.#library.queue.find((e) => e.id !== this.episode?.id);
    if (!next) return false;
    if (this.episode && !this.#begun) this.#library.removeFromQueue(this.episode.id); // skipped
    await this.play(next);
    return true;
  }

  /** Stop and unload. */
  stop(): void {
    if (!this.episode) return;
    this.#finishCurrent();
    this.#unload();
  }

  #unload(): void {
    const el = this.#el;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    this.episode = null;
    this.show = undefined;
    this.playing = false;
    this.buffering = false;
    this.error = '';
    this.#startAt = null;
    this.chapters = [];
    this.cues = [];
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
  }

  #finishCurrent(): void {
    const episode = this.episode;
    if (!episode) return;
    this.#save(true);
    this.#events.stopped?.(this, episode, this.show);
  }

  async #onEnded(): Promise<void> {
    const episode = this.episode;
    if (!episode) return;
    this.#library.markPlayed(episode, true);
    this.#events.stopped?.(this, episode, this.show);
    this.episode = null;
    if (!(await this.playNextInQueue())) this.#unload();
  }

  #onTime(): void {
    const el = this.#el;
    if (!el || !this.episode || this.#startAt !== null || el.error) return;
    this.position = el.currentTime;
    this.#save(false);
    const now = Date.now();
    if (now - this.#lastTick >= 5000 && !el.paused) {
      this.#lastTick = now;
      this.#positionState();
      this.#events.tick?.(this);
    }
  }

  #save(force: boolean): void {
    const now = Date.now();
    if (!this.episode || this.#startAt !== null || (!force && now - this.#lastSave < 5000)) return;
    this.#lastSave = now;
    const el = this.#el;
    const duration = el && Number.isFinite(el.duration) ? el.duration : this.duration;
    this.#savedAt = el && !el.error ? el.currentTime : this.position;
    this.#library.updateProgress(this.episode, this.#savedAt, duration);
    if (force) void this.#library.flush();
  }

  /** The page is being hidden or closed: save the place reached now, not in a few seconds. */
  saveNow(): void {
    if (this.playing) this.#save(true); else this.#saveMoved();
  }

  /** Paused: where the media element really is, if that is not what was saved. */
  #saveMoved(): void {
    const el = this.#el;
    if (el && !el.error && this.#startAt === null && this.#savedAt !== el.currentTime) this.#save(true); else void this.#library.flush();
  }

  #metadata(): void {
    if (!('mediaSession' in navigator) || !this.episode) return;
    const art = this.episode.image || this.show?.image;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: this.episode.title,
      artist: this.show?.author || this.show?.title || '',
      album: this.show?.title ?? '',
      artwork: art ? [{ src: art, sizes: '512x512' }] : [],
    });
  }

  #setSessionState(): void {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = this.episode ? (this.playing ? 'playing' : 'paused') : 'none';
  }

  #positionState(): void {
    const el = this.#el;
    if (!('mediaSession' in navigator) || !el || !Number.isFinite(el.duration) || el.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({ duration: el.duration, position: Math.min(el.currentTime, el.duration), playbackRate: el.playbackRate || 1 });
    } catch { /* older browsers */ }
  }

  #mediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler) => { try { ms.setActionHandler(action, handler); } catch { /* unsupported action */ } };
    set('play', () => void this.resume());
    set('pause', () => this.pause());
    set('stop', () => this.stop());
    set('seekbackward', (d) => this.skip(-(d.seekOffset ?? SKIP_BACK)));
    set('seekforward', (d) => this.skip(d.seekOffset ?? SKIP_FORWARD));
    set('seekto', (d) => { if (typeof d.seekTime === 'number') this.seekTo(d.seekTime); });
    set('previoustrack', () => this.previous());
    set('nexttrack', () => void this.next());
  }

  /** Keyboard media keys (when the browser passes them to the page rather than Media Session). */
  handleMediaKey(key: string): boolean {
    switch (key) {
      case 'MediaPlayPause': this.toggle(); return true;
      case 'MediaPlay': void this.resume(); return true;
      case 'MediaPause': this.pause(); return true;
      case 'MediaStop': this.stop(); return true;
      case 'MediaTrackNext': void this.next(); return true;
      case 'MediaTrackPrevious': this.previous(); return true;
      case 'MediaFastForward': this.skip(SKIP_FORWARD); return true;
      case 'MediaRewind': this.skip(-SKIP_BACK); return true;
      default: return false;
    }
  }
}
