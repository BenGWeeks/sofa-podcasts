/**
 * The app's services, wired together once: library, player, router, payments, Nostr.
 * Components import `app` and read its reactive state.
 */
import type { ServerConfig } from '../../shared/api.ts';
import { AUTO_STATUS, PAYMENTS } from '../../shared/features.ts';
import { api } from './api.ts';
import { idbKV } from './kv.ts';
import { Library } from './library/library.svelte.ts';
import { Router } from './nav/router.svelte.ts';
import { Sources } from './sources.svelte.ts';
import { NostrClient, RelayPublisher, StatusController, localNostrStorage, shareNote, boostNote, type SharedItem } from './nostr/index.ts';
import { PaymentService } from './payments/service.ts';
import { forgetSavedWallet, storageStateStore } from './payments/state.ts';
import type { BoostRequest, PaymentMeta, PaymentResult, PreparedPayment, WalletStatus } from './payments/types.ts';
import { WalletSource } from './payments/wallet-source.ts';
import { Player } from './player/player.svelte.ts';
import { publicGuid, publicLink, publicShowGuid } from './public-links.ts';
import type { Episode, Show } from './types.ts';
import { effectiveValue } from './value.ts';

declare const __APP_VERSION__: string;
export const VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'ok' | 'error';
}

/** Streaming sats are sent in batches: every five minutes of listening, and when playback stops. */
export const STREAM_BATCH_SECONDS = 300;

export const FEED_RETRY_MS = 60_000;
const FEED_RETRIES = 5;

const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];

class App {
  config = $state<ServerConfig>({ discovery: 'itunes', sources: { apple: true, lightning: true }, nostrRelays: DEFAULT_RELAYS, envWallet: false, mockWallet: false, defaultDailyBudgetSats: 1000, dictation: false, version: VERSION });
  toasts = $state<Toast[]>([]);
  wallet = $state<WalletStatus>({ configured: false, source: null, walletLabel: null, enabled: false, mock: false, dailyBudgetSats: 1000, spentTodaySats: 0, satsPerMinute: 10, streamingShows: [] });
  nostrPaired = $state(false);
  nostrApproved = $state(false);
  nostrShareStatus = $state(false);
  nostrPubkey = $state<string | null>(null);
  /** The video layer is showing (now-playing screen with a video episode). */
  serverOk = $state(true);

  router = new Router();
  /** Which discovery sources are switched on (Settings → Discovery). */
  sources = new Sources(globalThis.localStorage ?? null, () => this.config.discovery === 'podcastindex', (change) => api.saveSource(change));
  library = new Library(idbKV());
  walletSource = new WalletSource(storageStateStore(localStorage));
  payments: PaymentService;
  nostr: NostrClient;
  status: StatusController;
  player: Player;

  #toastId = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Seconds listened per show since the last stream payment. */
  #streamSeconds = new Map<string, number>();
  #lastTickAt = 0;

  constructor() {
    // This version cannot pay, so it keeps no wallet connection that an earlier one saved.
    if (!PAYMENTS) forgetSavedWallet(localStorage);
    this.payments = new PaymentService({
      state: storageStateStore(localStorage),
      wallet: this.walletSource.current,
      defaultDailyBudget: 1000,
      getJson: (url) => api.fetchJson(url),
      appVersion: VERSION,
    });
    this.nostr = new NostrClient(localNostrStorage(localStorage), new RelayPublisher(), () => this.config.nostrRelays);
    this.status = new StatusController({
      enabled: () => AUTO_STATUS && this.nostr.statusAllowed,
      account: () => this.nostr.session,
      publish: async (event, signal) => { await this.nostr.publish(event, { signal }); },
      onError: () => { /* a missed status is not worth a toast */ },
    });
    this.player = new Player(this.library, {
      tick: (p) => this.#onTick(p),
      paused: (p) => { this.#flushStream(p.episode, p.show); this.status.paused(); },
      stopped: (_p, episode, show) => { this.#flushStream(episode, show); void this.status.stopped(); },
    });
    this.#syncNostr();
  }

  async start(): Promise<void> {
    this.router.start();
    try {
      this.config = await api.config();
      this.sources.fromServer(this.config.sources, !!this.config.sourcesUnreadable);
      // Rebuild with the .env budget default now that we know it.
      this.payments = new PaymentService({
        state: storageStateStore(localStorage),
        wallet: this.walletSource.current,
        defaultDailyBudget: this.config.defaultDailyBudgetSats,
        getJson: (url) => api.fetchJson(url),
        appVersion: VERSION,
      });
      if (PAYMENTS) this.walletSource.useMock(this.config.mockWallet);
      if (PAYMENTS && this.config.envWallet) this.walletSource.setEnvConnection(await api.envWallet());
    } catch {
      this.serverOk = false;
      this.sources.serverDown();
    }
    this.refreshWallet();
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

  refreshWallet(): void {
    this.wallet = this.payments.status();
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

  prepareBoost(req: BoostRequest): PreparedPayment {
    return this.payments.prepareBoost(req);
  }

  async confirmBoost(confirmId: string): Promise<PaymentResult> {
    try { return await this.payments.confirm(confirmId); } finally { this.refreshWallet(); }
  }

  #onTick(p: Player): void {
    const now = Date.now();
    const elapsed = this.#lastTickAt ? Math.min(15, (now - this.#lastTickAt) / 1000) : 5;
    this.#lastTickAt = now;
    const episode = p.episode, show = p.show;
    if (!episode) return;
    // Now listening (posts only if sharing is on; the controller avoids repeats).
    void this.status.playing({
      title: episode.title,
      by: show?.title ?? '',
      remainingSeconds: (Math.max(0, (p.duration || episode.duration) - p.position)) / (p.rate || 1),
    });
    // Streaming sats.
    if (!this.#streamable(episode, show)) return;
    const total = (this.#streamSeconds.get(episode.showKey) ?? 0) + elapsed;
    this.#streamSeconds.set(episode.showKey, total);
    if (total >= STREAM_BATCH_SECONDS) this.#flushStream(episode, show);
  }

  #streamable(episode: Episode | null, show: Show | undefined): boolean {
    return PAYMENTS && !!episode && this.wallet.enabled && this.wallet.streamingShows.includes(episode.showKey) && !!effectiveValue(show?.value, episode.value);
  }

  #flushStream(episode: Episode | null, show: Show | undefined): void {
    this.#lastTickAt = 0;
    if (!episode || !this.#streamable(episode, show)) return;
    const seconds = this.#streamSeconds.get(episode.showKey) ?? 0;
    if (seconds < 60) return;
    this.#streamSeconds.set(episode.showKey, 0);
    const value = effectiveValue(show?.value, episode.value)!;
    this.payments.stream({ showKey: episode.showKey, minutes: seconds / 60, value, meta: this.meta(episode, show) })
      .then((r) => { if (r.paidSats) this.toast(`Streamed ${r.paidSats} sats to ${show?.title ?? 'this show'}`, 'ok'); })
      .catch((e) => this.toast((e as Error).message, 'error'))
      .finally(() => this.refreshWallet());
  }

  // --- Nostr ---

  #syncNostr(): void {
    this.nostrPaired = this.nostr.paired;
    this.nostrApproved = this.nostr.approved;
    this.nostrShareStatus = this.nostr.settings.shareStatus;
    this.nostrPubkey = this.nostr.session?.userPubkey ?? null;
  }

  /** Forget the signer straight away. Clearing a live status is tried behind the scenes. */
  unpairNostr(): void {
    void this.nostr.unpair(this.status.drop());
    this.#syncNostr();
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

  sharedItem(episode: Episode, show: Show | undefined, withTime: boolean): SharedItem {
    const item: SharedItem = { title: episode.title, by: show?.title ?? '', link: publicLink(episode, show) };
    const itemGuid = publicGuid(episode, show), showGuid = publicShowGuid(episode, show);
    if (itemGuid) item.itemGuid = itemGuid;
    if (showGuid) item.showGuid = showGuid;
    if (withTime && this.player.episode?.id === episode.id) item.position = this.player.position;
    return item;
  }

  shareTemplate(episode: Episode, show: Show | undefined) {
    return shareNote(this.sharedItem(episode, show, true), Math.floor(Date.now() / 1000));
  }

  boostTemplate(episode: Episode, show: Show | undefined, sats: number, message: string) {
    return boostNote(this.sharedItem(episode, show, false), sats, message, Math.floor(Date.now() / 1000));
  }
}

export const app = new App();
