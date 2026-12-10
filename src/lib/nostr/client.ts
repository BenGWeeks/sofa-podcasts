/**
 * The app's Nostr side, in one place: the remote signer session, the relays, and the rule that
 * nothing is posted until the person has approved posting once on screen ("posts are public
 * and permanent"). Every post goes through `publish`, which checks that rule each time.
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import type { Publisher, PublishResult } from './publisher.ts';
import { isSavedSession, resumeSession, withoutSecret, type SavedSession, type Signer } from './signer.ts';

export interface NostrSettings {
  /** The person approved posting (the first-post confirmation). */
  approvedAt: number | null;
  /** Share "now listening" (NIP-38) while playing. Off by default. */
  shareStatus: boolean;
}

export interface NostrStorage {
  load(): { session: SavedSession | null; settings: NostrSettings };
  save(session: SavedSession | null, settings: NostrSettings): void;
}

export class NostrNotReady extends Error {}
/** Given up (or unpaired) before anything was posted. */
export class NostrCancelled extends Error {}

export interface PublishOptions {
  /** Give up: nothing is posted unless it is already on its way to the relays. */
  signal?: AbortSignal;
  /** Signed, and about to go to the relays: from here on it cannot be called back. */
  onSending?: () => void;
  /** Asked at the last moment, after signing: false, and it is not posted (the signed-in account changed meanwhile). */
  stillFor?: () => boolean;
}

/** The event and nothing else: whatever more a signer adds is not the person's to have posted. */
const standard = ({ id, pubkey, created_at, kind, tags, content, sig }: VerifiedEvent): VerifiedEvent => ({ id, pubkey, created_at, kind, tags, content, sig }) as VerifiedEvent;

/** Did the signer sign what it was given, and nothing else? */
function signedAsAsked(event: VerifiedEvent, asked: EventTemplate): boolean {
  return event.kind === asked.kind && event.content === asked.content && event.created_at === asked.created_at
    && JSON.stringify(event.tags) === JSON.stringify(asked.tags);
}

export const DEFAULT_NOSTR_SETTINGS: NostrSettings = { approvedAt: null, shareStatus: false };

export class NostrClient {
  #storage: NostrStorage;
  #publisher: Publisher;
  #relays: () => string[];
  #signer: Signer | null = null;
  #resume: (saved: SavedSession) => Signer;
  session: SavedSession | null;
  settings: NostrSettings;

  constructor(storage: NostrStorage, publisher: Publisher, relays: () => string[], resume: (saved: SavedSession) => Signer = resumeSession) {
    this.#storage = storage;
    this.#publisher = publisher;
    this.#relays = relays;
    this.#resume = resume;
    const loaded = storage.load();
    this.session = loaded.session;
    this.settings = loaded.settings;
  }

  get paired(): boolean {
    return this.session !== null;
  }

  get approved(): boolean {
    return this.settings.approvedAt !== null;
  }

  /** May the "now listening" status be posted right now? */
  get statusAllowed(): boolean {
    return this.paired && this.approved && this.settings.shareStatus;
  }

  /**
   * Take a new pairing. Whatever was paired before is closed (its signer, and its connections),
   * and posting has to be allowed again: an approval is for the account it was given for.
   */
  adopt(signer: Signer, saved: SavedSession): void {
    if (!isSavedSession(saved)) throw new Error('That pairing can’t be used: its account key is not one');
    const old = this.#signer;
    if (old && old !== signer) void old.close?.().catch(() => undefined);
    this.#signer = signer;
    this.session = saved;
    this.settings = { ...this.settings, approvedAt: null };
    this.#save();
  }

  /**
   * Forget the pairing, at once. Approval is forgotten too: a new pairing asks again.
   * `last` (clearing the live status) is sent with the old signer if it still answers. The
   * promise is for that farewell only: there is no need to wait for it.
   */
  unpair(last: EventTemplate | null = null): Promise<void> {
    const signer = this.#signer, session = this.session, approved = this.approved;
    this.#signer = null;
    this.session = null;
    this.settings = { ...DEFAULT_NOSTR_SETTINGS };
    this.#save();
    return this.#farewell(signer, session, approved ? last : null);
  }

  async #farewell(signer: Signer | null, session: SavedSession | null, last: EventTemplate | null): Promise<void> {
    if (!signer || !session) return;
    try {
      if (last) await this.#publisher.publish(await this.#sign(signer, session, last), this.#relays());
    } catch { /* the signer is away: the status expires by itself */ }
    try { await signer.close?.(); } catch { /* already closed */ }
  }

  async #sign(signer: Signer, session: SavedSession, template: EventTemplate): Promise<VerifiedEvent> {
    const event = await signer.signEvent(template);
    if (event.pubkey !== session.userPubkey) throw new NostrNotReady('The signer signed as someone else');
    if (!signedAsAsked(event, template)) throw new NostrNotReady('The signer changed the post, so it was not sent');
    return standard(event);
  }

  /**
   * Another window changed what is saved (paired, unpaired, allowed posting): take it as it is
   * now. The same pairing keeps its session (the same object: a post waiting for the phone goes
   * on); a signer for a pairing that is no longer the saved one is let go.
   */
  reload(): void {
    const loaded = this.#storage.load(), was = this.session, now = loaded.session;
    const same = !!was && !!now && was.clientSecret === now.clientSecret && was.userPubkey === now.userPubkey && was.bunker.pubkey === now.bunker.pubkey;
    if (!same && this.#signer) { const old = this.#signer; this.#signer = null; void old.close?.().catch(() => undefined); }
    this.session = same ? was : now;
    this.settings = loaded.settings;
  }

  approve(now = Date.now()): void {
    this.settings = { ...this.settings, approvedAt: now };
    this.#save();
  }

  setShareStatus(on: boolean): void {
    this.settings = { ...this.settings, shareStatus: on };
    this.#save();
  }

  #save(): void {
    this.#storage.save(this.session, this.settings);
  }

  /**
   * Sign remotely without posting: a zap request (NIP-57), which the recipient's Lightning address
   * gets, not the relays. The same rules as posting: paired, and posting approved. Aborting while
   * the signer is waited for gives nothing back, even if it signs later.
   */
  async sign(template: EventTemplate, { signal }: Pick<PublishOptions, 'signal'> = {}): Promise<VerifiedEvent> {
    const session = this.session;
    if (!session) throw new NostrNotReady('Pair a Nostr signer first (Settings → Nostr)');
    if (!this.approved) throw new NostrNotReady('Posting has not been approved yet');
    if (signal?.aborted) throw new NostrCancelled('Not signed');
    this.#signer ??= this.#resume(session);
    const event = await new Promise<VerifiedEvent>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new NostrCancelled('Not signed')), { once: true });
      this.#sign(this.#signer!, session, template).then(resolve, reject);
    });
    if (this.session !== session || !this.approved) throw new NostrCancelled('Not signed: the signer was unpaired');
    if (signal?.aborted) throw new NostrCancelled('Not signed');
    return event;
  }

  /**
   * Sign remotely and post. Refuses unless paired and approved. Aborting while the signer is
   * being waited for posts nothing, even if it signs later. Once the post is on its way to the
   * relays it is too late, and the real result is returned.
   */
  async publish(template: EventTemplate, { signal, onSending, stillFor }: PublishOptions = {}): Promise<{ event: VerifiedEvent; result: PublishResult }> {
    const session = this.session;
    if (!session) throw new NostrNotReady('Pair a Nostr signer first (Settings → Nostr)');
    if (!this.approved) throw new NostrNotReady('Posting has not been approved yet');
    if (signal?.aborted) throw new NostrCancelled('Not posted');
    this.#signer ??= this.#resume(session);
    const event = await new Promise<VerifiedEvent>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new NostrCancelled('Not posted')), { once: true });
      this.#sign(this.#signer!, session, template).then(resolve, reject);
    });
    // The last moment it can be stopped.
    if (this.session !== session) throw new NostrCancelled('Not posted: the signer was unpaired');
    if (signal?.aborted) throw new NostrCancelled('Not posted');
    if (stillFor && !stillFor()) throw new NostrCancelled('Not posted: the signed-in account changed');
    onSending?.();
    const result = await this.#publisher.publish(event, this.#relays());
    if (!result.ok.length) throw new Error('No relay accepted the post');
    return { event, result };
  }
}

export const NOSTR_KEY = 'sofa-podcasts:nostr';

/** Keep the session and settings in localStorage (this app's browser profile). */
export function localNostrStorage(storage: Pick<Storage, 'getItem' | 'setItem'>, key = NOSTR_KEY): NostrStorage {
  return {
    load() {
      try {
        const raw = JSON.parse(storage.getItem(key) ?? 'null') as { session?: unknown; settings?: Partial<NostrSettings> } | null;
        const session = isSavedSession(raw?.session) ? { ...raw!.session, bunker: withoutSecret(raw!.session.bunker) } : null;
        const settings: NostrSettings = {
          approvedAt: session && typeof raw?.settings?.approvedAt === 'number' ? raw.settings.approvedAt : null,
          shareStatus: raw?.settings?.shareStatus === true,
        };
        // Saved by an earlier version, with the secret: write it back without.
        if (session && (raw!.session as SavedSession).bunker.secret) storage.setItem(key, JSON.stringify({ session, settings }));
        return { session, settings };
      } catch {
        return { session: null, settings: { ...DEFAULT_NOSTR_SETTINGS } };
      }
    },
    save(session, settings) {
      storage.setItem(key, JSON.stringify({ session, settings }));
    },
  };
}
