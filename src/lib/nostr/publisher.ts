/** Sending signed events to relays. Tests use MockPublisher; nothing in tests reaches a relay. */
import { SimplePool } from 'nostr-tools/pool';
import type { VerifiedEvent } from 'nostr-tools/pure';

export interface PublishResult {
  ok: string[];
  failed: string[];
}

export interface Publisher {
  publish(event: VerifiedEvent, relays: string[]): Promise<PublishResult>;
}

export class RelayPublisher implements Publisher {
  #pool = new SimplePool();

  async publish(event: VerifiedEvent, relays: string[]): Promise<PublishResult> {
    const results = await Promise.allSettled(this.#pool.publish(relays, event));
    const ok: string[] = [], failed: string[] = [];
    results.forEach((r, i) => (r.status === 'fulfilled' ? ok : failed).push(relays[i]!));
    return { ok, failed };
  }
}

export class MockPublisher implements Publisher {
  readonly sent: { event: VerifiedEvent; relays: string[] }[] = [];
  async publish(event: VerifiedEvent, relays: string[]): Promise<PublishResult> {
    this.sent.push({ event, relays });
    return { ok: [...relays], failed: [] };
  }
}
