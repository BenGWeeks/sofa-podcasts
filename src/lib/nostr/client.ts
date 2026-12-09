/**
 * The app's Nostr side, in one place: the remote signer session, the relays, and the rule that
 * nothing is posted until the person has approved posting once on screen ("posts are public
 * and permanent"). Every post goes through `publish`, which checks that rule each time.
 */
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import type { Publisher, PublishResult } from './publisher.ts';
import { isSavedSession, resumeSession, type SavedSession, type Signer } from './signer.ts';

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

  adopt(signer: Signer, saved: SavedSession): void {
    this.#signer = signer;
    this.session = saved;
    this.#save();
  }

  /** Forget the pairing. Approval is forgotten too: a new pairing asks again. */
  async unpair(): Promise<void> {
    try { await this.#signer?.close?.(); } catch { /* already closed */ }
    this.#signer = null;
    this.session = null;
    this.settings = { ...DEFAULT_NOSTR_SETTINGS };
    this.#save();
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

  /** Sign remotely and post. Refuses unless paired and approved. */
  async publish(template: EventTemplate): Promise<{ event: VerifiedEvent; result: PublishResult }> {
    if (!this.session) throw new NostrNotReady('Pair a Nostr signer first (Settings → Nostr)');
    if (!this.approved) throw new NostrNotReady('Posting has not been approved yet');
    this.#signer ??= this.#resume(this.session);
    const event = await this.#signer.signEvent(template);
    if (event.pubkey !== this.session.userPubkey) throw new NostrNotReady('The signer signed as someone else');
    const result = await this.#publisher.publish(event, this.#relays());
    if (!result.ok.length) throw new Error('No relay accepted the post');
    return { event, result };
  }
}

/** Keep the session and settings in localStorage (this app's browser profile). */
export function localNostrStorage(storage: Pick<Storage, 'getItem' | 'setItem'>, key = 'sofa-podcasts:nostr'): NostrStorage {
  return {
    load() {
      try {
        const raw = JSON.parse(storage.getItem(key) ?? 'null') as { session?: unknown; settings?: Partial<NostrSettings> } | null;
        const session = isSavedSession(raw?.session) ? raw!.session : null;
        const settings: NostrSettings = {
          approvedAt: session && typeof raw?.settings?.approvedAt === 'number' ? raw.settings.approvedAt : null,
          shareStatus: raw?.settings?.shareStatus === true,
        };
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
