// @vitest-environment node
/**
 * How the NWC client reads a wallet's answers, through a fake relay in memory (no network): only
 * error codes that mean "not paid" count as not paid; anything else after the request went out
 * is unknown; and the wallet's own error text never comes out.
 */
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import { describe, expect, it } from 'vitest';
import { hexBytes, parseNwcUri } from '../server/payments/nwc-uri.ts';
import { NwcWallet, type SocketLike } from '../server/payments/nwc-wallet.ts';
import { PaymentError } from '../server/payments/wallet.ts';

// Made-up keys for these tests: never a real wallet.
const WALLET_KEY = hexBytes('55'.repeat(32));
const CLIENT_SECRET = '66'.repeat(32);
const conn = parseNwcUri(`nostr+walletconnect://${getPublicKey(WALLET_KEY)}?relay=wss://relay.example.com&secret=${CLIENT_SECRET}`);

type Reply = { error: { code: string; message: string } } | { relayRefuses: true } | { drop: true };

/** A relay and wallet in one: answers the request as told. */
function fakeRelay(reply: Reply) {
  return (): SocketLike => {
    const s: SocketLike = {
      onopen: null, onmessage: null, onerror: null, onclose: null,
      close: () => undefined,
      send(data: string) {
        const msg = JSON.parse(data) as [string, ...unknown[]];
        const push = (m: unknown[]) => queueMicrotask(() => s.onmessage?.({ data: JSON.stringify(m) }));
        if (msg[0] === 'REQ' && msg[1] === 'info') push(['EOSE', 'info']);
        if (msg[0] !== 'EVENT') return;
        const request = msg[1] as { id: string };
        if ('relayRefuses' in reply) return push(['OK', request.id, false, 'blocked']);
        if ('drop' in reply) return queueMicrotask(() => s.onclose?.({}));
        const content = nip04.encrypt(WALLET_KEY, getPublicKey(hexBytes(CLIENT_SECRET)), JSON.stringify({ result_type: 'pay_invoice', error: reply.error }));
        push(['EVENT', 'answer', finalizeEvent({ kind: 23195, created_at: 1, tags: [['e', request.id]], content }, WALLET_KEY)]);
      },
    };
    queueMicrotask(() => s.onopen?.({}));
    return s;
  };
}

const pay = async (reply: Reply) => {
  const wallet = new NwcWallet(conn, { socket: fakeRelay(reply), timeoutMs: 2000 });
  return wallet.payInvoice('lnbc1u1pfake', 100_000).then(() => null, (e: unknown) => e as PaymentError);
};

describe('wallet answers', () => {
  it('a code that means "not paid" is not paid, and keeps only the code', async () => {
    for (const code of ['INSUFFICIENT_BALANCE', 'QUOTA_EXCEEDED', 'RATE_LIMITED', 'RESTRICTED', 'UNAUTHORIZED', 'NOT_IMPLEMENTED']) {
      const e = await pay({ error: { code, message: '<b>your balance is 3 sats</b>' } });
      expect(e).toBeInstanceOf(PaymentError);
      expect(e).toMatchObject({ stage: 'refused', code, definite: true });
      expect(e!.message).not.toMatch(/balance is|<b>/);
    }
  });

  it('any other code (PAYMENT_FAILED, INTERNAL, OTHER, made up) is unknown: it may have paid', async () => {
    for (const code of ['PAYMENT_FAILED', 'INTERNAL', 'OTHER', 'SOMETHING_NEW']) {
      const e = await pay({ error: { code, message: 'route failed after HTLC was sent' } });
      expect(e).toMatchObject({ stage: 'unknown', definite: false });
      expect(e!.code).toBeUndefined();
      expect(e!.message).not.toMatch(/route|HTLC/);
    }
  });

  it('a relay that refuses the request, or drops after it was sent, is unknown', async () => {
    expect(await pay({ relayRefuses: true })).toMatchObject({ stage: 'unknown' });
    expect(await pay({ drop: true })).toMatchObject({ stage: 'unknown' });
  });
});
