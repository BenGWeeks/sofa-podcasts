/**
 * NIP-38 user statuses: "now listening".
 *
 * Kind 30315 is addressable by its `d` tag, and each `d` is one status slot. NIP-38 defines two:
 *   - "general": what the person says they are doing ("Working", "Hiking"), set by hand;
 *   - "music": "what you are currently listening to", set live by a player, expiring when the
 *     track stops.
 * We publish podcast listening as "music". Using "general" would overwrite the status the person
 * set by hand in another client, and it is not meant to expire as playback moves on. "music" is
 * the live listening slot that clients already show as "listening to"; NIP-38 allows other `d`
 * values ("podcast") but no client would show them. So: `d` = "music" and a NIP-40
 * `expiration`; an empty status clears it when playback stops.
 *
 * It never carries a web address, though NIP-38 allows a link: it is posted with nobody looking,
 * and a paid feed's pages can be the listener's own, which no rule can tell for certain.
 */
import type { EventTemplate } from 'nostr-tools/pure';

export const STATUS_KIND = 30315;
export type StatusSlot = 'music' | 'general';

export interface NowListening {
  /** Episode (or track) title. */
  title: string;
  /** Show (or artist). */
  by: string;
  /** Seconds left at the current speed (0 or less: unknown). */
  remainingSeconds: number;
}

/** Statuses never claim more than this ahead: a crashed player's status is gone in 30 minutes. */
export const MAX_STATUS_TTL = 30 * 60;
/** Nor less than this: near the end of an episode, one post lasts until it is over. */
export const MIN_STATUS_TTL = 3 * 60;
/** A live status is renewed when this little of it is left (so never sooner than two minutes after the last post). */
export const RENEW_WITHIN = 60;

/**
 * What an address, a login or a code looks like: "https://…", "www.…", "example.com/…", "me@example.com",
 * "192.0.2.1", "token=…", and a long run of letters and digits together. A name alone ("Booking.com") is only a name.
 */
const PRIVATE_LOOKING = /:\/\/|\bwww\.|\S@\S|[\p{L}\p{N}-]\.\p{L}{2,}\.?(?:\/|[?#]\S|:\d)|\b\d{1,3}(?:\.\d{1,3}){3}\b|\w=\w|(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}/iu;

/** The name, or nothing at all when any of it could be private: cutting pieces out would leave others behind. */
function publicName(name: string): string {
  const text = name.slice(0, 1000);
  return PRIVATE_LOOKING.test(text) ? '' : text.trim().replace(/\s+/g, ' ');
}

export function listeningContent(item: NowListening): string {
  return ([item.title, item.by].map(publicName).filter(Boolean).join(' – ') || 'A podcast').slice(0, 280);
}

export function expiryFor(item: NowListening, nowSeconds: number): number {
  const left = item.remainingSeconds > 0 ? Math.ceil(item.remainingSeconds) : MAX_STATUS_TTL;
  return nowSeconds + Math.max(MIN_STATUS_TTL, Math.min(left, MAX_STATUS_TTL));
}

export function listeningStatus(item: NowListening, nowSeconds: number, slot: StatusSlot = 'music'): EventTemplate {
  const tags = [['d', slot], ['expiration', String(expiryFor(item, nowSeconds))]];
  return { kind: STATUS_KIND, created_at: nowSeconds, tags, content: listeningContent(item) };
}

/** An empty status clears the slot (NIP-38). */
export function clearedStatus(nowSeconds: number, slot: StatusSlot = 'music'): EventTemplate {
  return { kind: STATUS_KIND, created_at: nowSeconds, tags: [['d', slot]], content: '' };
}

export interface StatusControllerDeps {
  /** Aborted as soon as the status is no longer wanted: it must then not be posted, signed or not. */
  publish: (event: EventTemplate, signal?: AbortSignal) => Promise<void>;
  /** Sharing switched on (and the first post approved). Checked again when its turn comes. */
  enabled: () => boolean;
  /** Who is paired now. What was queued for one account is never posted by the next. */
  account?: () => unknown;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onError?: (error: unknown) => void;
  slot?: StatusSlot;
  /** Clear the status after this long paused. */
  pauseGraceMs?: number;
}

/**
 * Turns player events into as few status posts as possible: one when something starts or
 * resumes, a refresh before the last one expires, and a clear on stop (or after a while
 * paused). Call `playing` whenever the player ticks; it decides whether to post.
 */
export class StatusController {
  #deps: StatusControllerDeps;
  #live: { key: string; expires: number } | null = null;
  #pauseTimer: unknown = null;
  #busy: Promise<void> = Promise.resolve();
  /** The statuses naming an episode that have not been posted yet. */
  #pending = new AbortController();

  constructor(deps: StatusControllerDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return Math.floor((this.#deps.now ?? Date.now)() / 1000);
  }

  /** One post at a time, in order. `signal`: for one that names an episode; a clear has none. */
  #send(event: EventTemplate, signal?: AbortSignal): Promise<void> {
    const account = this.#deps.account?.();
    this.#busy = this.#busy.then(async () => {
      if (account !== this.#deps.account?.()) return;
      if (signal && (signal.aborted || !this.#deps.enabled())) return;
      await this.#deps.publish(event, signal);
    }).catch((e) => { if (!signal?.aborted) this.#deps.onError?.(e); });
    return this.#busy;
  }

  /** Whatever names an episode and is not posted yet never will be. */
  #cancelPending(): AbortSignal {
    this.#pending.abort();
    this.#pending = new AbortController();
    return this.#pending.signal;
  }

  #cancelPause(): void {
    if (this.#pauseTimer !== null) (this.#deps.clearTimer ?? clearTimeout)(this.#pauseTimer as ReturnType<typeof setTimeout>);
    this.#pauseTimer = null;
  }

  /** Playing `item`. Posts if it is new, or the live status is about to expire. */
  playing(item: NowListening): Promise<void> {
    this.#cancelPause();
    if (!this.#deps.enabled()) return Promise.resolve();
    const key = `${item.title}\u0001${item.by}`;
    const now = this.#now();
    if (this.#live && this.#live.key === key && this.#live.expires - now > RENEW_WITHIN) return Promise.resolve();
    const event = listeningStatus(item, now, this.#deps.slot);
    this.#live = { key, expires: expiryFor(item, now) };
    return this.#send(event, this.#cancelPending());
  }

  /** Paused: clear the status if still paused after the grace period. */
  paused(): void {
    if (!this.#live || this.#pauseTimer !== null) return;
    this.#pauseTimer = (this.#deps.setTimer ?? setTimeout)(() => {
      this.#pauseTimer = null;
      void this.stopped();
    }, this.#deps.pauseGraceMs ?? 2 * 60_000);
  }

  /** Stopped or finished: clear the status now. */
  stopped(): Promise<void> {
    const clear = this.drop();
    return clear ? this.#send(clear) : Promise.resolve();
  }

  /** Forget the live status, and return the post that clears it (null: there is none). */
  drop(): EventTemplate | null {
    this.#cancelPause();
    this.#cancelPending();
    if (!this.#live) return null;
    this.#live = null;
    return clearedStatus(this.#now(), this.#deps.slot);
  }
}
