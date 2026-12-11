/**
 * The app's services, wired together once: library, player, router, payments, Nostr.
 * Components import `app` and read its reactive state.
 */
import type { ServerConfig } from '../../shared/api.ts';
import { AUTO_STATUS, WALLET } from '../../shared/features.ts';
import { api, walletApi } from './api.ts';
import { idbKV } from './kv.ts';
import { TipFeeds } from './feed/tip-feeds.ts';
import { Library } from './library/library.svelte.ts';
import { Router } from './nav/router.svelte.ts';
import { Sources } from './sources.svelte.ts';
import { MAX_PAIRED, NOSTR_KEY, NostrClient, RelayPublisher, SocketReader, StatusController, TooManyAccounts, localNostrStorage, shareNote, boostNote, type SharedItem } from './nostr/index.ts';
import { fetchAccount, isProfile, localAccountStore, NO_PROFILE, type AccountProfile, type Kept } from './nostr/account.ts';
import type { RelayReader } from './nostr/comments.ts';
import type { SavedSession, Signer } from './nostr/signer.ts';
import { forgetBrowserPayments } from './payments/legacy.ts';
import type { BoostRequest, PaymentMeta, PaymentResult, PreparedPayment, WalletStatus } from '../../shared/payments.ts';
import { Player } from './player/player.svelte.ts';
import type { Episode, Show } from './types.ts';

declare const __APP_VERSION__: string;
export const VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'ok' | 'error';
}

/** An account paired on this TV, as the account menu shows it. */
export interface PairedAccount {
  pubkey: string;
  /** The one signed in now. */
  active: boolean;
  /** A request to its phone timed out ("Phone not answering"), and none has been signed since. */
  notAnswering: boolean;
  /** Its own profile (kind 0), as kept or read this session; null: none known. */
  profile: AccountProfile | null;
}

export const FEED_RETRY_MS = 60_000;
const FEED_RETRIES = 5;

const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
/** Relays asked for the signed-in profile, at most. */
const MAX_PROFILE_RELAYS = 6;
/** How many keys' profile lookups a session remembers (so a key isn't asked about twice). */
const MAX_ACCOUNT_OUTCOMES = 16;

class App {
  config = $state<ServerConfig>({ discovery: 'itunes', sources: { apple: true, lightning: true }, nostrRelays: DEFAULT_RELAYS, dictation: false, version: VERSION });
  toasts = $state<Toast[]>([]);
  /** As the server last said (payments are made there). */
  wallet = $state<WalletStatus>({ configured: false, walletLabel: null, keptIn: null, enabled: false, dailyBudgetSats: 1000, spentSats: 0, maxPaymentSats: 500 });
  nostrPaired = $state(false);
  nostrApproved = $state(false);
  nostrShareStatus = $state(false);
  nostrPubkey = $state<string | null>(null);
  /** Every account paired on this TV, the signed-in one first, then the most recently used. */
  nostrAccounts = $state.raw<PairedAccount[]>([]);
  /**
   * Which pairing this is (an id, the same while the pairing is unchanged; null: none). An open
   * dialog that acts for the signed-in account (Sign out, Allow posting, Share) is bound to it.
   */
  pairing = $state<string | null>(null);
  #pairingIds = new WeakMap<SavedSession, string>();
  #pairingCount = 0;
  /** The signed-in key's own profile (kind 0): its name and picture, for the header. */
  account = $state.raw<AccountProfile | null>(null);
  /** Reads the profile from the relays (tests put a pretend one here). */
  accountReader: RelayReader = new SocketReader();
  /** The video layer is showing (now-playing screen with a video episode). */
  serverOk = $state(true);

  router = new Router();
  /** Which discovery sources are switched on (Settings → Discovery). */
  sources = new Sources(globalThis.localStorage ?? null, () => this.config.discovery === 'podcastindex', (change) => api.saveSource(change));
  library = new Library(idbKV());
  /** Which feed gets each show's tips: only what the owner confirmed in Boost. */
  tipFeeds = new TipFeeds(idbKV());
  nostr: NostrClient;
  status: StatusController;
  player: Player;

  #toastId = 0;
  /** The server's config has loaded: its relays are the ones to ask (never the built-in ones). */
  #relaysKnown = $state(false);
  #accounts = localAccountStore(globalThis.localStorage);
  /**
   * What this session's profile lookups came to, per key: the profile (or the kept one, if newer),
   * NO_PROFILE, or failed (no relay answered) with the profile shown then. A key in here, or being
   * looked up, is not asked about again this session. Only the newest few are remembered.
   */
  #accountOutcomes = new Map<string, Kept | { failed: true; profile: AccountProfile | null }>();
  /** Lookups running, per key: a lookup whose key was signed out of since comes to nothing. */
  #accountAsking = new Map<string, symbol>();
  #retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    // The browser keeps nothing about payments: an earlier version's settings (and any wallet) go.
    forgetBrowserPayments(localStorage);
    this.nostr = new NostrClient(localNostrStorage(localStorage), new RelayPublisher(), () => this.config.nostrRelays);
    this.nostr.onMarked = () => this.#syncNostr(); // "Phone not answering", set or cleared
    this.status = new StatusController({
      enabled: () => AUTO_STATUS && this.nostr.statusAllowed,
      account: () => this.nostr.session,
      publish: async (event, signal) => { await this.nostr.publish(event, { signal }); },
      onError: () => { /* a missed status is not worth a toast */ },
    });
    this.player = new Player(this.library, {
      tick: (p) => this.#onTick(p),
      paused: () => { this.status.paused(); },
      stopped: () => { void this.status.stopped(); },
    });
    this.#syncNostr();
  }

  async start(): Promise<void> {
    this.router.start();
    // Paired or unpaired in another window (or tab) of this app: the header follows. Listened for
    // before anything is waited for, then storage is read again for whatever changed before.
    addEventListener('storage', (e) => { if (e.key === NOSTR_KEY || e.key === null) this.#reloadNostr(); });
    this.#reloadNostr();
    try {
      this.config = await api.config();
      this.sources.fromServer(this.config.sources, !!this.config.sourcesUnreadable);
      this.#relaysKnown = true;
    } catch {
      this.serverOk = false;
      this.sources.serverDown();
    }
    this.#knowAccount();
    await this.refreshWallet();
    await this.library.load();
    if (Object.keys(this.library.shows).length) void this.refreshLibrary();
    setInterval(() => void this.refreshLibrary(), 30 * 60_000);
    addEventListener('pagehide', () => { this.player.saveNow(); void this.status.stopped(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.player.saveNow(); });
  }

  /** Is voice search there now? (Sofa may have started after this page asked.) */
  async checkDictation(): Promise<void> {
    try { this.#useConfig(await api.config()); } catch { /* keep what we knew */ }
  }

  /**
   * The config again, if it hasn't loaded yet (the server didn't answer at start): Search and
   * Settings ask on opening, until it has. Its switches and whether there is a key are used then.
   */
  async loadConfig(): Promise<void> {
    if (this.sources.known) return;
    try { this.#useConfig(await api.config()); } catch { /* asked again next time */ }
  }

  #useConfig(config: ServerConfig): void {
    this.config.dictation = config.dictation;
    // Not loaded at start: the discovery config now (until then no source is asked for anything).
    if (!this.sources.known) {
      this.config.discovery = config.discovery;
      this.config.sources = config.sources;
      this.config.sourcesUnreadable = config.sourcesUnreadable;
      this.sources.fromServer(config.sources, !!config.sourcesUnreadable);
      this.serverOk = true;
    }
    if (!this.#relaysKnown) {
      this.config.nostrRelays = config.nostrRelays;
      this.#relaysKnown = true;
      this.#knowAccount();
    }
  }

  /**
   * Look for new episodes, and say so when a show's feed has stopped answering (once, not every
   * half hour). Those are asked again after one minute, then two, four and so on: at start-up the
   * TV is often on before its network is.
   */
  async refreshLibrary(): Promise<void> {
    const known = new Set(Object.keys(this.library.stale));
    await this.library.refreshAll();
    const failed = Object.keys(this.library.stale), fresh = failed.filter((key) => !known.has(key));
    if (!fresh.length) return;
    this.#retryFeeds(fresh);
    const title = this.library.shows[fresh[0]!]?.title ?? 'One show';
    if (failed.length > 1 && failed.length === this.library.subscribedKeys.length) this.toast('Couldn’t check your shows for new episodes. Is the TV online?', 'error');
    else this.toast(`Couldn’t check ${title}${fresh.length > 1 ? ` and ${fresh.length - 1} more` : ''} for new episodes`, 'error');
  }

  #retryFeeds(keys: string[], attempt = 0): void {
    clearTimeout(this.#retryTimer);
    if (attempt >= FEED_RETRIES) return; // the half-hourly look goes on
    this.#retryTimer = setTimeout(async () => {
      await this.library.refreshAll(keys);
      const left = keys.filter((key) => this.library.stale[key]);
      if (left.length) this.#retryFeeds(left, attempt + 1);
    }, FEED_RETRY_MS * 2 ** attempt);
  }

  toast(text: string, tone: Toast['tone'] = 'info'): void {
    const id = ++this.#toastId;
    this.toasts = [...this.toasts, { id, text, tone }].slice(-3);
    setTimeout(() => { this.toasts = this.toasts.filter((t) => t.id !== id); }, tone === 'error' ? 7000 : 4500);
  }

  /** Locked off in the build: the server is never asked. */
  async refreshWallet(): Promise<void> {
    if (!WALLET) return;
    try { this.wallet = await walletApi.wallet(); } catch { /* keep what we had */ }
  }

  /** Apply what a payment call returned, or say why it failed. */
  async walletCall(call: () => Promise<WalletStatus>): Promise<boolean> {
    try { this.wallet = await call(); return true; } catch (e) { this.toast((e as Error).message, 'error'); return false; }
  }

  // --- value for value ---

  meta(episode: Episode, show: Show | undefined): PaymentMeta {
    const meta: PaymentMeta = { podcast: show?.title ?? '', episode: episode.title, feedUrl: show?.feedUrl ?? episode.showKey };
    if (show?.podcastGuid) meta.podcastGuid = show.podcastGuid;
    meta.episodeGuid = episode.guid;
    if (this.player.episode?.id === episode.id) {
      meta.timestampSeconds = Math.floor(this.player.position);
      meta.speed = this.player.rate;
    }
    return meta;
  }

  async prepareBoost(req: BoostRequest): Promise<PreparedPayment> {
    if (!WALLET) throw new Error('This version of Sofa Podcasts cannot pay from a wallet');
    return walletApi.prepareBoost(req);
  }

  async confirmBoost(confirmId: string): Promise<PaymentResult> {
    if (!WALLET) throw new Error('This version of Sofa Podcasts cannot pay from a wallet');
    try { return await walletApi.confirmBoost(confirmId); } finally { void this.refreshWallet(); }
  }

  #onTick(p: Player): void {
    const episode = p.episode, show = p.show;
    if (!episode) return;
    // Now listening (posts only if sharing is on; the controller avoids repeats).
    void this.status.playing({
      title: episode.title,
      by: show?.title ?? '',
      remainingSeconds: (Math.max(0, (p.duration || episode.duration) - p.position)) / (p.rate || 1),
    });
  }

  // --- Nostr ---

  /** The id of the pairing the client holds now. */
  #pairingId(): string | null {
    const session = this.nostr.session;
    if (!session) return null;
    if (!this.#pairingIds.has(session)) this.#pairingIds.set(session, `pairing-${++this.#pairingCount}`);
    return this.#pairingIds.get(session)!;
  }

  /** The server's config has loaded: `config.nostrRelays` are the configured relays (else not known yet). */
  get relaysKnown(): boolean {
    return this.#relaysKnown;
  }

  #reloadNostr(): void {
    this.nostr.reload();
    this.#syncNostr();
  }

  /** The keys of every account paired when last synced. */
  #pairedKeys = new Set<string>();

  #syncNostr(): void {
    const paired = new Set([this.nostr.session?.userPubkey, ...this.nostr.others.map((a) => a.session.userPubkey)].filter((k): k is string => !!k));
    // Signed out of (here, or in another window): this session's word on it goes too. (Switched
    // away from, it is still paired: its profile is kept.)
    for (const was of this.#pairedKeys) if (!paired.has(was)) this.#forgetAccount(was);
    this.#pairedKeys = paired;
    this.pairing = this.#pairingId();
    this.nostrPaired = this.nostr.paired;
    this.nostrApproved = this.nostr.approved;
    this.nostrShareStatus = this.nostr.settings.shareStatus;
    this.nostrPubkey = this.nostr.session?.userPubkey ?? null;
    this.#knowAccount();
  }

  /** The profile shown for a key now: this session's lookup, else the kept one; null if none. */
  #profileOf(pubkey: string): AccountProfile | null {
    const outcome = this.#accountOutcomes.get(pubkey), kept = this.#accounts.load(pubkey);
    const known = outcome && 'failed' in outcome ? outcome.profile : outcome;
    return isProfile(known) ? known : isProfile(kept) ? kept : null;
  }

  /** The header's profile and the account menu's list, as known now. */
  #showAccounts(): void {
    const active = this.nostr.session, pubkey = this.nostrPubkey;
    this.account = pubkey ? this.#profileOf(pubkey) : null;
    this.nostrAccounts = [
      ...(active ? [{ pubkey: active.userPubkey, active: true, notAnswering: !!this.nostr.settings.notAnswering, profile: this.account }] : []),
      ...this.nostr.others.map((a) => ({ pubkey: a.session.userPubkey, active: false, notAnswering: !!a.settings.notAnswering, profile: this.#profileOf(a.session.userPubkey) })),
    ];
  }

  /** Every paired account's profile: shown as kept, and asked for once a session per key. */
  #knowAccount(): void {
    this.#showAccounts();
    // Asked once the server's config has loaded, only of its relays (none: not asked), once a
    // session per key.
    if (!this.#relaysKnown || !this.config.nostrRelays.length) return;
    for (const { pubkey } of this.nostrAccounts) {
      if (this.#accountOutcomes.has(pubkey) || this.#accountAsking.has(pubkey)) continue;
      const token = Symbol(pubkey);
      this.#accountAsking.set(pubkey, token);
      void this.#askAccount(pubkey, token).finally(() => { if (this.#accountAsking.get(pubkey) === token) this.#accountAsking.delete(pubkey); });
    }
  }

  /** Forget this session's lookup of a key (and one still running comes to nothing); `stored`: its kept profile too. */
  #forgetAccount(pubkey: string, stored = false): void {
    this.#accountOutcomes.delete(pubkey);
    this.#accountAsking.delete(pubkey);
    if (stored) this.#accounts.forget(pubkey);
  }

  #accountOutcome(pubkey: string, outcome: Kept | { failed: true; profile: AccountProfile | null }): void {
    this.#accountOutcomes.delete(pubkey);
    this.#accountOutcomes.set(pubkey, outcome);
    for (const k of this.#accountOutcomes.keys()) { if (this.#accountOutcomes.size <= MAX_ACCOUNT_OUTCOMES) break; this.#accountOutcomes.delete(k); }
  }

  async #askAccount(pubkey: string, token: symbol): Promise<void> {
    const relays = this.config.nostrRelays.slice(0, MAX_PROFILE_RELAYS);
    let newest: AccountProfile | null;
    const current = () => this.#accountAsking.get(pubkey) === token;
    try {
      newest = await fetchAccount(pubkey, { relays, reader: this.accountReader });
    } catch {
      if (!current()) return;
      // Nobody answered: what was shown stays shown, for the rest of the session.
      this.#accountOutcome(pubkey, { failed: true, profile: this.#profileOf(pubkey) });
      return;
    }
    if (!current()) return; // signed out of meanwhile: nothing kept
    const had = this.#accounts.load(pubkey);
    const now: Kept = isProfile(had) && (!newest || had.at >= newest.at) ? had : newest ?? had ?? NO_PROFILE;
    this.#accountOutcome(pubkey, now);
    if (now !== had) this.#accounts.save(pubkey, now);
    this.#showAccounts();
  }

  /**
   * Sign out of the signed-in account: its pairing and approval go, and so does what this TV kept
   * of its profile. The most recently used other account is signed in instead, if any. Its signer
   * is let go straight away; clearing a live status with it is tried behind the scenes.
   */
  unpairNostr(): void {
    const pubkey = this.nostrPubkey;
    void this.nostr.unpair(this.status.drop());
    if (pubkey) this.#forgetAccount(pubkey, true);
    this.#syncNostr();
  }

  /** Sign out of one account (the signed-in one: unpairNostr): its pairing and what was kept of it go. */
  signOutOf(pubkey: string): void {
    if (pubkey === this.nostrPubkey) { this.unpairNostr(); return; }
    this.nostr.forget(pubkey);
    this.#forgetAccount(pubkey, true);
    this.#syncNostr();
  }

  /**
   * Sign in as another account paired on this TV, at once (no phone). As signing out of this one
   * and in as that one: its live status cleared, what was waiting for it dropped, and dialogs
   * acting for it closed (App), but its pairing kept.
   */
  switchAccount(pubkey: string): void {
    if (pubkey === this.nostrPubkey) return;
    // Signed out of in another window since the menu was drawn: nothing changes (not even the status).
    if (!this.nostr.others.some((a) => a.session.userPubkey === pubkey)) throw new Error('That account isn’t paired on this TV');
    void this.nostr.switchTo(pubkey, this.status.drop());
    this.#syncNostr();
  }

  /**
   * A pairing has been made (PairDialog): signed in with it. The same account as one paired
   * already (Pair again) replaces its pairing and keeps its settings; another is added, if there
   * is room (else TooManyAccounts, and nothing changes: the caller closes the signer).
   */
  adoptPairing(signer: Signer, saved: SavedSession): void {
    if (!this.nostr.canAdopt(saved.userPubkey)) throw new TooManyAccounts(`Sofa Podcasts keeps up to ${MAX_PAIRED} accounts. Sign out of one to add another.`);
    const switching = this.nostr.session !== null && this.nostr.session.userPubkey !== saved.userPubkey;
    void this.nostr.adopt(signer, saved, switching ? this.status.drop() : null);
    this.#syncNostr();
  }

  /**
   * The dialog acting on the pairing right now (Sign out, a new pairing taking hold): the
   * change it makes is its own, so App's pairing effect leaves that dialog to close itself (one
   * toast, one Back). Not reactive: set just before its action, cleared once that has settled.
   */
  acting: object | null = null;

  /**
   * Is this still the pairing a dialog was opened with? Read from storage now, just before acting
   * (another window may have saved another pairing, and its storage event not come yet). If not,
   * the dialog acts for nobody and writes nothing over the other window's pairing. Saying so, and
   * closing the dialog, is App's alone (its pairing effect): once, with one Back.
   */
  stillSignedIn(pairing: string | null | undefined): boolean {
    this.#reloadNostr();
    return pairing === this.#pairingId();
  }

  /** Off stops a status that is still waiting to be signed, then clears the one that is showing. */
  shareListening(on: boolean): void {
    this.nostr.setShareStatus(on);
    if (!on) void this.status.stopped(); // the signer may be slow to answer, or away
    this.#syncNostr();
  }

  nostrChanged(): void {
    this.#syncNostr();
  }

  /**
   * What a post says of an episode: for now, never its titles ("a podcast episode"). Whether a
   * show is public can't yet be told reliably (a paid feed's titles can carry the listener's own
   * link); shows found through a public directory may be named once that is recorded.
   */
  sharedItem(episode: Episode, _show: Show | undefined, withTime: boolean): SharedItem {
    const item: SharedItem = { title: '', by: '' };
    if (withTime && this.player.episode?.id === episode.id) item.position = this.player.position;
    return item;
  }

  shareTemplate(episode: Episode, show: Show | undefined) {
    return shareNote(this.sharedItem(episode, show, true), Math.floor(Date.now() / 1000));
  }

  boostTemplate(_episode: Episode, _show: Show | undefined, sats: number, message: string) {
    return boostNote(undefined, sats, message, Math.floor(Date.now() / 1000));
  }
}

export const app = new App();
