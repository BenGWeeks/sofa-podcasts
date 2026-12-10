/**
 * A Nostr Wallet Connect (NIP-47) wallet, on the server only.
 *
 * It can send exactly four methods (ALLOWED_METHODS); `requestEvent` refuses anything else.
 * Payments only reach here through PaymentService, which checks that payments are on, the
 * daily budget, and (for boosts) the on-screen confirmation, before calling payKeysend or
 * payInvoice. One request is one short visit to a relay: read the wallet's info event (which
 * encryption it speaks), send the request (kind 23194), wait for its answer (kind 23195).
 */
import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import { hexBytes, type NwcConnection } from './nwc-uri.ts';
import { PaymentError, UNPAID_CODES, type KeysendRequest, type Wallet } from './wallet.ts';

export const ALLOWED_METHODS = Object.freeze(['pay_keysend', 'pay_invoice', 'get_info', 'get_balance'] as const);
export type NwcMethod = (typeof ALLOWED_METHODS)[number];

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

type Encryption = 'nip44_v2' | 'nip04';
const MAX_CONTENT = 64 * 1024;

export function requestEvent(conn: NwcConnection, method: string, params: Record<string, unknown>, encryption: Encryption, createdAt: number): Event {
  if (!(ALLOWED_METHODS as readonly string[]).includes(method)) throw new PaymentError(`Refusing NWC method "${String(method).slice(0, 32)}"`, 'not-sent');
  const sk = hexBytes(conn.secret);
  const payload = JSON.stringify({ method, params });
  const content = encryption === 'nip44_v2'
    ? nip44.encrypt(payload, nip44.getConversationKey(sk, conn.walletPubkey))
    : nip04.encrypt(sk, conn.walletPubkey, payload);
  const tags = [['p', conn.walletPubkey], ...(encryption === 'nip44_v2' ? [['encryption', 'nip44_v2']] : [])];
  return finalizeEvent({ kind: 23194, created_at: createdAt, tags, content }, sk);
}

export function chooseEncryption(info: Event | null): Encryption {
  const named = info?.tags.find((t) => t[0] === 'encryption')?.[1]?.split(/\s+/) ?? [];
  return named.includes('nip44_v2') ? 'nip44_v2' : 'nip04';
}

function decrypt(conn: NwcConnection, content: string): string {
  if (content.length > MAX_CONTENT) throw new PaymentError('The wallet sent an answer that is too large', 'unknown');
  const sk = hexBytes(conn.secret);
  return content.includes('?iv=') ? nip04.decrypt(sk, conn.walletPubkey, content) : nip44.decrypt(content, nip44.getConversationKey(sk, conn.walletPubkey));
}

export interface NwcWalletOptions {
  socket?: SocketFactory;
  timeoutMs?: number;
  now?: () => number;
}

export class NwcWallet implements Wallet {
  readonly kind = 'nwc' as const;
  #conn: NwcConnection;
  #socket: SocketFactory;
  #timeoutMs: number;
  #now: () => number;

  constructor(conn: NwcConnection, options: NwcWalletOptions = {}) {
    this.#conn = conn;
    this.#socket = options.socket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async payKeysend(req: KeysendRequest): Promise<{ preimage?: string }> {
    const result = await this.request('pay_keysend', { amount: req.amountMsats, pubkey: req.pubkey, tlv_records: req.tlvRecords });
    return { preimage: typeof result.preimage === 'string' ? result.preimage : undefined };
  }

  async payInvoice(invoice: string, amountMsats: number): Promise<{ preimage?: string }> {
    const result = await this.request('pay_invoice', { invoice, amount: amountMsats });
    return { preimage: typeof result.preimage === 'string' ? result.preimage : undefined };
  }

  /** Each relay once, in order. A request the wallet answered (even with an error) is not retried elsewhere. */
  async request(method: NwcMethod, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    let last: Error = new PaymentError('No relay to try', 'not-sent');
    for (const url of this.#conn.relays) {
      try { return await this.#viaRelay(url, method, params); } catch (e) {
        last = e as Error;
        // Only a request that never left may be tried on the next relay: never pay twice.
        if (!(e instanceof PaymentError) || e.stage !== 'not-sent') throw e;
      }
    }
    throw last;
  }

  #viaRelay(url: string, method: NwcMethod, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const conn = this.#conn;
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket: SocketLike | null = null;
      let info: Event | null = null;
      let requestId = '';
      const done = (error: Error | null, value?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(noEose);
        try { socket?.close(); } catch { /* closed */ }
        if (error) reject(error); else resolve(value!);
      };
      // Before the request is sent nothing can have been paid: a definite failure. After, unknown.
      const lost = (why: string) => new PaymentError(requestId ? `${why} (the payment may still have gone through)` : why, requestId ? 'unknown' : 'not-sent');
      const timer = setTimeout(() => done(lost(requestId ? 'The wallet did not answer in time' : 'Could not reach the wallet relay')), this.#timeoutMs);
      let noEose: ReturnType<typeof setTimeout> | undefined;
      const send = (msg: unknown[]) => { try { socket?.send(JSON.stringify(msg)); } catch { done(lost('The relay connection failed')); } };
      const ask = () => {
        send(['CLOSE', 'info']);
        let event: Event;
        try { event = requestEvent(conn, method, params, chooseEncryption(info), this.#now()); } catch (e) { return done(e as Error); }
        requestId = event.id;
        send(['REQ', 'answer', { kinds: [23195], authors: [conn.walletPubkey], '#e': [requestId] }]);
        send(['EVENT', event]);
      };
      try { socket = this.#socket(url); } catch { done(lost('The relay connection failed')); return; }
      socket.onopen = () => send(['REQ', 'info', { kinds: [13194], authors: [conn.walletPubkey], limit: 1 }]);
      socket.onerror = () => done(lost('The relay connection failed'));
      socket.onclose = () => done(lost('The relay closed the connection'));
      socket.onmessage = (ev) => {
        if (typeof ev.data !== 'string' || ev.data.length > MAX_CONTENT * 2) return;
        let msg: unknown;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!Array.isArray(msg)) return;
        const [type, sub, payload] = msg as [unknown, unknown, unknown];
        if (type === 'EVENT' && sub === 'info' && !requestId) {
          const e = payload as Event;
          if (e && e.kind === 13194 && e.pubkey === conn.walletPubkey && verifyEvent(e)) info = e;
        } else if (type === 'EOSE' && sub === 'info' && !requestId) {
          ask();
        } else if (type === 'OK' && sub === requestId && requestId && msg[2] === false) {
          // The relay says no, but it had the request: it can't be proved that no wallet saw it.
          done(new PaymentError('The relay would not pass the request on', 'unknown'));
        } else if (type === 'EVENT' && sub === 'answer' && requestId) {
          const e = payload as Event;
          if (!e || e.kind !== 23195 || e.pubkey !== conn.walletPubkey || !e.tags?.some((t) => t[0] === 'e' && t[1] === requestId) || !verifyEvent(e)) return;
          let answer: { result_type?: unknown; error?: { code?: unknown; message?: unknown } | null; result?: unknown };
          try { answer = JSON.parse(decrypt(conn, e.content)); } catch { return done(new PaymentError('The wallet sent an answer that could not be read', 'unknown')); }
          if (answer.error) {
            // Only codes that mean "not paid" count as not paid. The wallet's own text is not kept.
            const code = typeof answer.error.code === 'string' && UNPAID_CODES.has(answer.error.code) ? answer.error.code : undefined;
            return done(code ? new PaymentError('The wallet did not pay', 'refused', code) : new PaymentError('The wallet answered with an error', 'unknown'));
          }
          if (answer.result_type !== method || !answer.result || typeof answer.result !== 'object') return done(new PaymentError('The wallet sent an unexpected answer', 'unknown'));
          done(null, answer.result as Record<string, unknown>);
        }
      };
      noEose = setTimeout(() => { if (!settled && !requestId) ask(); }, 3000);
    });
  }
}
