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
  /** A request to this account's phone timed out: "Phone not answering" until one is signed. */
  notAnswering?: true;
}

/**
 * Another account paired on this TV, not the one signed in now: its pairing and its own settings,
 * kept as the signed-in one's are, and when it was last the signed-in one.
 */
export interface StoredAccount {
  session: SavedSession;
  settings: NostrSettings;
  usedAt: number;
}

export interface NostrStorage {
  /** `others`: the other accounts paired, most recently used first (none: absent). */
  load(): { session: SavedSession | null; settings: NostrSettings; others?: StoredAccount[] };
  save(session: SavedSession | null, settings: NostrSettings, others?: StoredAccount[]): void;
}

/** At most this many accounts are paired on the TV at once (the signed-in one included). */
export const MAX_PAIRED = 4;

export class NostrNotReady extends Error {}
/** Given up (or unpaired) before anything was posted. */
export class NostrCancelled extends Error {}
/** A pairing for a new account, with MAX_PAIRED paired already: one is signed out of first. */
export class TooManyAccounts extends Error {}

/** What is said when the phone doesn't answer a request in time (Amber's connection removed, say). */
export const PHONE_NOT_ANSWERING = 'Your phone didn’t answer. If you removed Sofa from your signer, pair again.';
/** The phone didn't answer a signing request in time: its account is marked "Phone not answering". */
export class PhoneNotAnswering extends NostrNotReady {
  constructor() { super(PHONE_NOT_ANSWERING); }
}
/** The signer gave up waiting for the phone (NIP46_TIMEOUT_MS): nostr-tools says "timeout after …ms". */
const timedOut = (e: unknown) => e instanceof Error && /timeout after \d+\s*ms/i.test(e.message);
/** The same pairing (not just the same account: a pairing replaced by Pair again is another). */
const samePairing = (a: SavedSession | null | undefined, b: SavedSession | null | undefined) =>
  !!a && !!b && a.clientSecret === b.clientSecret && a.userPubkey === b.userPubkey && a.bunker.pubkey === b.bunker.pubkey;
const unmarked = ({ notAnswering: _, ...settings }: NostrSettings): NostrSettings => settings;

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
  /** The signed-in account's pairing (null: none paired). */
  session: SavedSession | null;
  /** The signed-in account's settings. */
  settings: NostrSettings;
  /** The other accounts paired, most recently used first (never the signed-in one). */
  others: StoredAccount[];
  /** A request to a phone timed out, or one was signed again: its account's mark changed (saved). */
  onMarked: () => void = () => {};

  constructor(storage: NostrStorage, publisher: Publisher, relays: () => string[], resume: (saved: SavedSession) => Signer = resumeSession) {
    this.#storage = storage;
    this.#publisher = publisher;
    this.#relays = relays;
    this.#resume = resume;
    const loaded = storage.load();
    this.session = loaded.session;
    this.settings = loaded.settings;
    this.others = loaded.others ?? [];
  }

  /** Would a pairing for this account be taken (adopt)? Yes if it is paired already, or there is room. */
  canAdopt(pubkey: string): boolean {
    return this.session?.userPubkey === pubkey || this.others.some((a) => a.session.userPubkey === pubkey) || this.accountCount < MAX_PAIRED;
  }

  /** How many accounts are paired, the signed-in one included. */
  get accountCount(): number {
    return (this.session ? 1 : 0) + this.others.length;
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
   * Take a new pairing, and sign in with it. For an account already paired (Pair again) it
   * replaces that account's pairing and keeps its settings (posting allowed or not, Now
   * listening), and clears "Phone not answering". For a new account (MAX_PAIRED at most, else
   * TooManyAccounts, and nothing changes) posting has to be allowed: an approval is for the
   * account it was given for. The account signed in before stays paired, as another account;
   * its signer is closed (its connections too), after `last` (clearing its live status) is sent
   * with it if it was another account and allowed posting.
   */
  adopt(signer: Signer, saved: SavedSession, last: EventTemplate | null = null): Promise<void> {
    if (!isSavedSession(saved)) throw new Error('That pairing can’t be used: its account key is not one');
    const pubkey = saved.userPubkey, was = this.session, wasSettings = this.settings, old = this.#signer;
    const again = was?.userPubkey === pubkey;
    const known = again ? undefined : this.others.find((a) => a.session.userPubkey === pubkey);
    if (!again && !known && this.accountCount >= MAX_PAIRED) throw new TooManyAccounts(`Sofa Podcasts keeps up to ${MAX_PAIRED} accounts. Sign out of one to add another.`);
    if (!again) {
      const rest = this.others.filter((a) => a !== known);
      this.others = was ? [{ session: was, settings: wasSettings, usedAt: Date.now() }, ...rest] : rest;
    }
    this.#signer = signer;
    this.session = saved;
    // A new account starts with posting not allowed (signed out before: as set then, as ever).
    this.settings = again ? unmarked(wasSettings) : known ? unmarked(known.settings) : was ? { ...DEFAULT_NOSTR_SETTINGS } : { ...unmarked(wasSettings), approvedAt: null };
    this.#save();
    if (!old || old === signer) return Promise.resolve();
    return this.#farewell(old, was, !again && wasSettings.approvedAt !== null ? last : null);
  }

  /**
   * Sign in as another account paired on this TV, at once: no phone is asked. As signing out of
   * the one signed in now (its signer closed, `last` sent with it first if it allowed posting)
   * without forgetting its pairing. The promise is for that farewell only.
   */
  switchTo(pubkey: string, last: EventTemplate | null = null): Promise<void> {
    if (this.session?.userPubkey === pubkey) return Promise.resolve();
    const target = this.others.find((a) => a.session.userPubkey === pubkey);
    if (!target) throw new Error('That account isn’t paired on this TV');
    const signer = this.#signer, session = this.session, settings = this.settings;
    this.#signer = null;
    this.others = [...(session ? [{ session, settings, usedAt: Date.now() }] : []), ...this.others.filter((a) => a !== target)];
    this.session = target.session;
    this.settings = target.settings;
    this.#save();
    return this.#farewell(signer, session, settings.approvedAt !== null ? last : null);
  }

  /** Forget another account's pairing (not the signed-in one: see unpair). */
  forget(pubkey: string): void {
    const rest = this.others.filter((a) => a.session.userPubkey !== pubkey);
    if (rest.length === this.others.length) return;
    this.others = rest;
    this.#save();
  }

  /**
   * Sign out of the signed-in account: its pairing forgotten, at once, and its settings (approval
   * too: a new pairing asks again). The most recently used other account is signed in instead,
   * if there is one. `last` (clearing the live status) is sent with the old signer if it still
   * answers. The promise is for that farewell only: there is no need to wait for it.
   */
  unpair(last: EventTemplate | null = null): Promise<void> {
    const signer = this.#signer, session = this.session, approved = this.approved;
    const [next, ...rest] = this.others;
    this.#signer = null;
    this.session = next?.session ?? null;
    this.settings = next ? next.settings : { ...DEFAULT_NOSTR_SETTINGS };
    this.others = rest;
    this.#save();
    return this.#farewell(signer, session, approved ? last : null);
  }

  /**
   * Mark (or clear) "Phone not answering" on the account this pairing is, if it is still paired
   * so. Written into the record as saved now, not this window's copy of it (another window may
   * have switched account or signed out since): only that mark changes, and this window then
   * takes the record as it is (so a post waiting for the old account is not sent for the new).
   */
  #mark(session: SavedSession, on: boolean): void {
    const now = (settings: NostrSettings) => (on ? { ...settings, notAnswering: true as const } : unmarked(settings));
    const saved = this.#storage.load();
    let { settings } = saved, others = saved.others ?? [], changed = false;
    if (samePairing(saved.session, session)) {
      if (!!settings.notAnswering !== on) { settings = now(settings); changed = true; }
    } else {
      others = others.map((a) => {
        if (!samePairing(a.session, session) || !!a.settings.notAnswering === on) return a;
        changed = true;
        return { ...a, settings: now(a.settings) };
      });
    }
    if (!changed) return;
    this.#storage.save(saved.session, settings, others);
    this.reload();
    this.onMarked();
  }

  async #farewell(signer: Signer | null, session: SavedSession | null, last: EventTemplate | null): Promise<void> {
    if (!signer || !session) return;
    try {
      if (last) await this.#publisher.publish(await this.#sign(signer, session, last), this.#relays());
    } catch { /* the signer is away: the status expires by itself */ }
    try { await signer.close?.(); } catch { /* already closed */ }
  }

  async #sign(signer: Signer, session: SavedSession, template: EventTemplate): Promise<VerifiedEvent> {
    let event: VerifiedEvent;
    try {
      event = await signer.signEvent(template);
    } catch (e) {
      // The phone didn't answer in time: its account is marked, and the person told what to do.
      if (timedOut(e)) { this.#mark(session, true); throw new PhoneNotAnswering(); }
      throw e;
    }
    if (event.pubkey !== session.userPubkey) throw new NostrNotReady('The signer signed as someone else');
    if (!signedAsAsked(event, template)) throw new NostrNotReady('The signer changed the post, so it was not sent');
    // That account's phone answered, as itself, with what it was asked for: the mark goes.
    this.#mark(session, false);
    return standard(event);
  }

  /**
   * Another window changed what is saved (paired, unpaired, allowed posting): take it as it is
   * now. The same pairing keeps its session (the same object: a post waiting for the phone goes
   * on); a signer for a pairing that is no longer the saved one is let go.
   */
  reload(): void {
    const loaded = this.#storage.load(), was = this.session, now = loaded.session;
    const same = samePairing(was, now);
    if (!same && this.#signer) { const old = this.#signer; this.#signer = null; void old.close?.().catch(() => undefined); }
    this.session = same ? was : now;
    this.settings = loaded.settings;
    this.others = loaded.others ?? [];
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
    this.#storage.save(this.session, this.settings, this.others);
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

/** A pairing as saved, read back through the same rules (its bunker's secret never kept); else null. */
function savedSession(raw: unknown): SavedSession | null {
  return isSavedSession(raw) ? { ...raw, bunker: withoutSecret(raw.bunker) } : null;
}

function savedSettings(raw: Partial<NostrSettings> | undefined, paired: boolean): NostrSettings {
  return {
    approvedAt: paired && typeof raw?.approvedAt === 'number' ? raw.approvedAt : null,
    shareStatus: raw?.shareStatus === true,
    ...(paired && raw?.notAnswering === true ? { notAnswering: true as const } : {}),
  };
}

/**
 * Keep the session and settings in localStorage (this app's browser profile): the signed-in
 * account's as `session` and `settings`, as ever (one account saved by an earlier version is
 * account 1, signed in, as it is), and any other accounts paired, each the same way, in
 * `accounts`. One key, written whole: another window reads it all as it is.
 */
export function localNostrStorage(storage: Pick<Storage, 'getItem' | 'setItem'>, key = NOSTR_KEY): NostrStorage {
  return {
    load() {
      try {
        const raw = JSON.parse(storage.getItem(key) ?? 'null') as { session?: unknown; settings?: Partial<NostrSettings>; accounts?: unknown } | null;
        let session = savedSession(raw?.session);
        let settings = savedSettings(raw?.settings, !!session);
        const seen = new Set(session ? [session.userPubkey] : []);
        let others: StoredAccount[] = [];
        for (const a of Array.isArray(raw?.accounts) ? raw.accounts as Partial<StoredAccount>[] : []) {
          const s = savedSession(a?.session);
          if (!s || seen.has(s.userPubkey)) continue;
          seen.add(s.userPubkey);
          others.push({ session: s, settings: savedSettings(a.settings, true), usedAt: Number(a.usedAt) || 0 });
        }
        others = others.sort((a, b) => b.usedAt - a.usedAt).slice(0, MAX_PAIRED - 1);
        // Never others with nobody signed in: the most recently used one is.
        if (!session && others.length) { const [first, ...rest] = others; session = first!.session; settings = first!.settings; others = rest; }
        // Saved by an earlier version, with the secret: write it back without.
        const secret = (v: unknown) => !!(v as SavedSession | undefined)?.bunker?.secret;
        if (secret(raw?.session) || (Array.isArray(raw?.accounts) && raw.accounts.some((a: { session?: unknown }) => secret(a?.session)))) {
          storage.setItem(key, JSON.stringify(others.length ? { session, settings, accounts: others } : { session, settings }));
        }
        return { session, settings, others };
      } catch {
        return { session: null, settings: { ...DEFAULT_NOSTR_SETTINGS }, others: [] };
      }
    },
    save(session, settings, others = []) {
      storage.setItem(key, JSON.stringify(others.length ? { session, settings, accounts: others } : { session, settings }));
    },
  };
}
