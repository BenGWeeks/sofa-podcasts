/**
 * Screens as a stack, mirrored in the browser history, so the remote's Back works the way Sofa
 * sends it to web apps (Alt+Left = history back) as well as Escape/Backspace on a keyboard.
 * Dialogs sit over the current screen and are history entries too, so Back closes them first.
 *
 * The history holds one guard entry below the app. Going back onto it means "Back with nowhere
 * left to go": from another tab we return to Home; on Home we ask Sofa for its home screen by
 * putting "[sofa:home]" at the start of the window title for a moment (Sofa reads the title just
 * after sending Back), and re-arm the guard. A standard web API, no Sofa-specific bridge.
 */
import type { NostrEpisode } from '../nostr-home.svelte.ts';
import type { Episode, Show } from '../types.ts';

/**
 * The Nostr pairing a dialog acts for (app.pairing: an id for it, never its contents; null: none).
 * A dialog with one is closed if the pairing changes while it is open, and acts for nobody else
 * (App, ConfirmDialog, ShareDialog).
 */
export type Pairing = string | null;

/** Opened from a card in Home's rows from Nostr; `account`: from the friends row, for this account. */
export interface NostrFrom { episode: NostrEpisode; account?: string | null }

export type Dialog =
  | { kind: 'keyboard'; title: string; value?: string; hint?: string; submitLabel?: string; secret?: boolean; onSubmit: (value: string, gone: AbortSignal) => void | Promise<void>; /** A signer's approval page to show over the keys (read when drawn; its attempt sets and clears it). */ approval?: () => string }
  | { kind: 'confirm'; title: string; body: string; confirmLabel: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; pairing?: Pairing }
  | { kind: 'boost'; episode: Episode; show?: Show }
  | { kind: 'share'; episode: Episode; show?: Show; pairing: Pairing }
  /**
   * Pairing a signer, started under `pairing` (null: signed out): its result is dropped if that
   * changes. `add`: another account, from the account menu. `again`: that account's phone stopped
   * answering, and it is being paired again (another account coming back is added instead).
   */
  | { kind: 'pair'; pairing: Pairing; add?: boolean; again?: string }
  /** The header's account menu (signed in): the accounts paired, Add account, Nostr settings, Sign out. */
  | { kind: 'account'; pairing: Pairing }
  | { kind: 'add-wallet' }
  /** Sofa is listening for a search: Back (or Cancel) stops it. */
  | { kind: 'listen'; onText: (text: string) => void }
  /**
   * A note from Home's rows from Nostr about an episode no one could name: the note itself.
   * `account`: opened from the friends row, for this account (it closes if that changes).
   */
  | ({ kind: 'nostr-note' } & NostrFrom)
  /** `focus: 'comments'`: opened to read the comments (from Now Playing). */
  /** `nostr`: opened from a card in Home's rows from Nostr (it closes if that card couldn't be shown now). */
  | { kind: 'episode'; episode: Episode; show?: Show; focus?: 'comments'; nostr?: NostrFrom };

interface OpenDialog {
  dialog: Dialog;
  returnFocus: HTMLElement | null;
  /** See whenLeaving. */
  onLeaving?: () => void;
}

export type Tab = 'home' | 'search' | 'library' | 'settings';

export type Screen =
  | { name: Tab; query?: string }
  | { name: 'show'; feedUrl: string; title?: string; image?: string }
  | { name: 'player' }
  | { name: 'chapters' }
  | { name: 'transcript' };

interface Entry {
  screen: Screen;
  /** data-key of the element focused when we left it, to restore on return. */
  focusKey?: string | null;
  /** What the screen wants back when it is returned to (Search: the words and the results). */
  kept?: unknown;
}

export const HOME_MARKER = '[sofa:home]';
const GUARD = 'sofa-podcasts:guard';

export class Router {
  stack = $state<Entry[]>([{ screen: { name: 'home' } }]);
  dialogs = $state<OpenDialog[]>([]);
  current = $derived(this.stack[this.stack.length - 1]!);
  /** The focus key to restore after the last navigation (consumed by the App). */
  restoreKey: string | null = null;
  /**
   * True after opening a screen (or a deep link): focus should go to the new screen's first
   * meaningful item as soon as it has loaded, not stay on the tab bar. The App clears it once
   * focus is placed, or as soon as the user moves focus themselves. True from the start: the
   * app opens on Home's first show, not on the menu.
   */
  contentFocus = true;
  #baseTitle = 'Sofa Podcasts';
  #titleTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Marks the history entries of the screens open now. Going to a tab doesn't step history back
   * over the screens it closes (history.go lands a moment later, and a show opened in between
   * would land under it: Back then stayed on the show). It turns the current entry into the tab's
   * and moves to a new epoch; the older entries left below count as below the root, like the guard.
   * Starts from the clock, so entries from before a reload are old too.
   */
  #epoch = Date.now();
  #afterClose: (() => void) | null = null;

  start(win: Window = window): void {
    win.history.replaceState({ [GUARD]: true }, '');
    win.history.pushState(this.#state(1, 0), '');
    win.addEventListener('popstate', (e) => this.#onPop(e.state as Record<string, unknown> | null, win));
  }

  #state(depth: number, dialogs: number) {
    return { depth, dialogs, epoch: this.#epoch };
  }

  get tab(): Tab {
    return this.stack[0]!.screen.name as Tab;
  }

  #remember(): void {
    const active = document.activeElement as HTMLElement | null;
    this.stack[this.stack.length - 1]!.focusKey = active?.dataset?.key ?? null;
  }

  push(screen: Screen): void {
    // From a dialog: the dialog's history entry becomes the new screen's.
    const fromDialog = this.dialogs.length > 0;
    this.dialogs = [];
    if (!fromDialog) this.#remember();
    this.stack.push({ screen });
    this.restoreKey = null;
    this.contentFocus = true;
    const state = this.#state(this.stack.length, 0);
    if (fromDialog) history.replaceState(state, ''); else history.pushState(state, '');
  }

  openDialog(dialog: Dialog): void {
    this.dialogs.push({ dialog, returnFocus: document.activeElement as HTMLElement | null });
    history.pushState(this.#state(this.stack.length, this.dialogs.length), '');
  }

  /**
   * Close the top dialog (as Back would). The browser does that a moment later: `after` runs
   * once the dialog has gone and the focus is back.
   */
  closeDialog(after?: () => void): void {
    if (!this.dialogs.length) { after?.(); return; }
    this.#afterClose = after ?? null;
    this.back();
  }

  /** Close the dialog at `index` and every one above it, as Back would (each one's `whenLeaving` first). */
  closeDialogsFrom(index: number): void {
    const closing = this.dialogs.slice(Math.max(0, index));
    if (!closing.length) return;
    for (const d of closing.reverse()) d.onLeaving?.();
    history.go(-closing.length);
  }

  /**
   * For a dialog that waits for something (a signature, speech): `stop` is called as soon as Back
   * is asked for, before the browser has gone back. It belongs to the dialog that is on top now:
   * Back from another one above it leaves it alone.
   */
  whenLeaving(stop: () => void): void {
    const top = this.dialogs.at(-1);
    if (top) top.onLeaving = stop;
  }

  /** Back has been asked for. */
  leaving(): void {
    this.dialogs.at(-1)?.onLeaving?.();
  }

  /** Go to a top-level tab, clearing anything stacked above. */
  tabTo(screen: Screen & { name: Tab }): void {
    // Choosing the tab you are already on (and nothing above it) changes nothing: it must not
    // throw away what is on it, such as search results.
    if (this.stack.length === 1 && !this.dialogs.length && this.tab === screen.name && !screen.query) return;
    const extra = this.stack.length - 1 + this.dialogs.length;
    this.dialogs = [];
    this.stack = [{ screen }];
    // Chosen from the tab bar: focus stays on that tab.
    this.restoreKey = `tab-${screen.name}`;
    this.contentFocus = false;
    // The entries of the screens we just closed become old: Back from here goes below the root.
    if (extra > 0) {
      this.#epoch += 1;
      history.replaceState(this.#state(1, 0), '');
    }
  }

  /** Go to a tab from somewhere else than the menu: focus goes to what is on it. */
  openTab(screen: Screen & { name: Tab }): void {
    this.tabTo(screen);
    this.restoreKey = null;
    this.contentFocus = true;
  }

  back(): void {
    this.leaving();
    history.back();
  }

  #onPop(state: Record<string, unknown> | null, win: Window): void {
    // Below the root: the guard, or an entry of screens a tab change closed.
    if (state?.[GUARD] || state?.epoch !== this.#epoch) {
      win.history.pushState(this.#state(1, 0), '');
      this.dialogs = [];
      this.contentFocus = false;
      if (this.stack.length > 1) this.#popTo(1);
      else if (this.tab !== 'home') {
        this.stack = [{ screen: { name: 'home' } }];
        this.restoreKey = 'tab-home';
      }
      else this.askSofaForHome();
      return;
    }
    const depth = typeof state?.depth === 'number' ? state.depth : 1;
    const dialogs = typeof state?.dialogs === 'number' ? state.dialogs : 0;
    if (dialogs < this.dialogs.length) {
      const closing = this.dialogs[dialogs];
      this.dialogs = this.dialogs.slice(0, dialogs);
      if (depth >= this.stack.length) {
        const back = closing?.returnFocus;
        const after = this.#afterClose;
        this.#afterClose = null;
        queueMicrotask(() => { if (back?.isConnected) back.focus({ preventScroll: true }); after?.(); });
        return;
      }
    }
    if (depth < this.stack.length) this.#popTo(depth);
  }

  #popTo(depth: number): void {
    this.stack = this.stack.slice(0, Math.max(1, depth));
    this.restoreKey = this.current.focusKey ?? null;
    this.contentFocus = false;
  }

  setTitle(title: string): void {
    this.#baseTitle = title;
    if (!this.#titleTimer) document.title = title;
  }

  askSofaForHome(): void {
    if (this.#titleTimer) clearTimeout(this.#titleTimer);
    document.title = `${HOME_MARKER} ${this.#baseTitle}`;
    this.#titleTimer = setTimeout(() => {
      this.#titleTimer = null;
      document.title = this.#baseTitle;
    }, 1500);
  }
}
