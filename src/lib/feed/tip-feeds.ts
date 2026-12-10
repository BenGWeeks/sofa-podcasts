/**
 * Which feed gets tips, per show: only ever what the owner confirmed in Boost, from Boost's own
 * read of the feed. Nothing else writes here (no library read, no refresh, no upgrade), and
 * nothing is guessed from saved shows or episodes. Older versions' records are not read: the
 * first tip for any show asks.
 */
import type { KV } from '../kv.ts';

/** A feed the owner confirmed for a show's tips. */
export interface TipFeed {
  /** The https address that read was finally made from (after redirects). */
  finalUrl: string;
  /** Its strict podcast:guid, if it had one. */
  feedGuid?: string;
  /** When it was confirmed (ms). */
  confirmedAt: number;
}

const PREFIX = 'tip-feed:';

/** What the owner was asked about isn't what is saved any more (another dialog confirmed a feed meanwhile). */
export class TipFeedChanged extends Error {
  constructor() { super('The feed confirmed for this show’s tips changed meanwhile'); }
}

const same = (a: TipFeed | undefined, b: TipFeed | undefined) =>
  a === b || (!!a && !!b && a.finalUrl === b.finalUrl && a.feedGuid === b.feedGuid && a.confirmedAt === b.confirmedAt);

const isTipFeed = (v: unknown): v is TipFeed => {
  const t = v as TipFeed | undefined;
  return !!t && typeof t.finalUrl === 'string' && t.finalUrl.startsWith('https://')
    && (t.feedGuid === undefined || (typeof t.feedGuid === 'string' && t.feedGuid !== '')) && typeof t.confirmedAt === 'number';
};

export class TipFeeds {
  #kv: KV;
  constructor(kv: KV) { this.#kv = kv; }

  /** As saved now, read afresh every time (another dialog may have confirmed another feed meanwhile). Throws if it can't be read. */
  async get(showKey: string): Promise<TipFeed | undefined> {
    const saved = await this.#kv.get<unknown>(PREFIX + showKey);
    return isTipFeed(saved) ? saved : undefined;
  }

  /**
   * The owner confirmed this feed for the show's tips, asked when `basedOn` was what was saved
   * (none: the first time). Saved only if that is still so, checked in the same transaction as
   * the write; otherwise TipFeedChanged, and nothing is saved. Resolves once it is saved; throws
   * if it couldn't be.
   */
  async confirm(showKey: string, read: { finalUrl: string; feedGuid?: string }, basedOn: TipFeed | undefined): Promise<TipFeed> {
    if (!read.finalUrl.startsWith('https://')) throw new Error('Only an https feed can be confirmed');
    const feed: TipFeed = { finalUrl: read.finalUrl, ...(read.feedGuid ? { feedGuid: read.feedGuid } : {}), confirmedAt: Date.now() };
    const saved = await this.#kv.swap(PREFIX + showKey, (now) => same(isTipFeed(now) ? now : undefined, basedOn), feed);
    if (!saved) throw new TipFeedChanged();
    return feed;
  }
}
