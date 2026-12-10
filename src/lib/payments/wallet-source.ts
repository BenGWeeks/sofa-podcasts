/**
 * Which wallet payments use right now (none at all while payments are locked off in the build,
 * shared/features.ts), in order:
 *   1. the fake wallet, when the server says NWC_MOCK=true (moves no money);
 *   2. a connection entered on the Settings screen (kept in this app's browser profile);
 *   3. NWC_URL from the server's .env, fetched once and held in memory only.
 * The connection string never leaves this module except to the NWC wallet itself.
 */
import { PAYMENTS } from '../../../shared/features.ts';
import { MockWallet } from './mock-wallet.ts';
import { NwcWallet } from './nwc-wallet.ts';
import { parseNwcUri, walletLabel, type NwcConnection } from './nwc-uri.ts';
import type { WalletInfo } from './service.ts';
import type { StateStore } from './state.ts';

export class WalletSource {
  #state: StateStore;
  #envUrl: string | null = null;
  #mock: MockWallet | null = null;
  #cache: { url: string; wallet: NwcWallet; label: string } | null = null;

  #unlocked: boolean;

  constructor(state: StateStore, unlocked = PAYMENTS) {
    this.#state = state;
    this.#unlocked = unlocked;
  }

  useMock(on: boolean): void {
    this.#mock = on ? new MockWallet() : null;
  }

  /** The .env connection, as the server handed it over. Invalid strings are ignored. */
  setEnvConnection(url: string | null): void {
    this.#envUrl = url && url.trim() ? url.trim() : null;
  }

  /** Save a connection typed or pasted on the Settings screen. Throws, in plain words, if it is not one. */
  saveConnection(url: string): string {
    const conn: NwcConnection = parseNwcUri(url);
    this.#state.update((s) => { s.nwcUrl = url.trim(); });
    return walletLabel(conn);
  }

  forgetConnection(): void {
    this.#state.update((s) => { delete s.nwcUrl; });
    this.#cache = null;
  }

  current = (): WalletInfo => {
    if (!this.#unlocked) return { wallet: null, source: null, label: null };
    if (this.#mock) return { wallet: this.#mock, source: 'mock', label: 'Pretend wallet (no real money)' };
    const saved = this.#state.get().nwcUrl;
    const url = saved ?? this.#envUrl;
    if (!url) return { wallet: null, source: null, label: null };
    if (this.#cache?.url !== url) {
      try {
        const conn = parseNwcUri(url);
        this.#cache = { url, wallet: new NwcWallet(conn), label: walletLabel(conn) };
      } catch {
        return { wallet: null, source: null, label: null };
      }
    }
    return { wallet: this.#cache.wallet, source: saved ? 'settings' : 'env', label: this.#cache.label };
  };
}
