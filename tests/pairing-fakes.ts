// Fakes for pairing with a phone signer: a relay pool that only notes what it is asked, and the
// phone's signed answer to a pairing code. Nothing here reaches a relay.
import type { AbstractSimplePool, SubscribeManyParams } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import type { Filter } from 'nostr-tools/filter';

export interface FakeSub { relays: string[]; filter: Filter; params: SubscribeManyParams; closed: number }

export class FakePool {
  static made: FakePool[] = [];
  subs: FakeSub[] = [];
  destroyed = 0;
  constructor() { FakePool.made.push(this); }
  subscribe(relays: string[], filter: Filter, params: SubscribeManyParams) {
    const sub: FakeSub = { relays, filter, params, closed: 0 };
    this.subs.push(sub);
    return { close: () => { sub.closed++; } };
  }
  destroy() { this.destroyed++; }
  publish() { return [] as Promise<string>[]; }
  /** Every relay of every subscription still open. */
  get open(): number { return this.destroyed ? 0 : this.subs.filter((s) => !s.closed).reduce((n, s) => n + s.relays.length, 0); }
}
export const fakePool = () => new FakePool() as unknown as AbstractSimplePool;

/** The parts of a pairing code: the TV's client key and the one-time secret. */
export function codeParts(uri: string): { clientPubkey: string; secret: string } {
  const u = new URL(uri);
  return { clientPubkey: u.host || u.pathname.replace(/^\/\//, ''), secret: u.searchParams.get('secret')! };
}

/** The phone's answer: signed by its transport key, to the TV's key, carrying `result`. */
export function phoneAnswer(uri: string, phone: Uint8Array = generateSecretKey(), result?: string): Event {
  const { clientPubkey, secret } = codeParts(uri);
  return finalizeEvent({
    kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', clientPubkey]],
    content: encrypt(JSON.stringify({ id: 'pairing', result: result ?? secret }), getConversationKey(phone, clientPubkey)),
  }, phone);
}

/** Hand an event to the open pairing subscription of the newest pool that has one. */
export function deliver(event: Event): void {
  for (const pool of [...FakePool.made].reverse()) {
    const sub = pool.subs.find((s) => s.filter.kinds?.includes(24133) && s.filter['#p'] && !s.filter.authors && !s.closed && !pool.destroyed);
    if (sub) { sub.params.onevent?.(event); return; }
  }
  throw new Error('No pairing subscription');
}

export { getPublicKey };
