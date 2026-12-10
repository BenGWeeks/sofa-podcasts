/**
 * A Nostr Wallet Connect (NIP-47) wallet, on the server only.
 *
 * It can send exactly four methods (ALLOWED_METHODS); `requestEvent` refuses anything else.
 * Payments only reach here through PaymentService, which checks that payments are on, the
 * daily budget, and (for boosts) the on-screen confirmation, before calling payKeysend or
 * payInvoice. One request is one short visit to a relay: read the wallet's info event (which
 * encryption it speaks), send the request (kind 23194), wait for its answer (kind 23195).
 *
 * Revocation reaches here: `stillAllowed` is asked immediately before the request is published,
 * on every relay tried, so switching payments off or removing the wallet stops a request that
 * has not gone out yet. Answers are checked strictly: the right `result_type`, the right shape,
 * and for an invoice a preimage that hashes to its payment hash. Anything else after the request
 * went out is `unknown` (it may have paid).
 */
import { createHash } from 'node:crypto';
import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import { hexBytes, type NwcConnection } from './nwc-uri.ts';
import { PaymentError, STOPPED, UNPAID_CODES, type KeysendRequest, type PayOptions, type Wallet } from './wallet.ts';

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

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * A Nostr event's shape, checked before anything in it is read (its tags, say): the fields of
 * the right types and sizes. Its signature is checked after (verifyEvent).
 */
export function isEventShape(e: unknown): e is Event {
  if (!isObject(e)) return false;
  if (typeof e.id !== 'string' || !HEX64.test(e.id) || typeof e.pubkey !== 'string' || !HEX64.test(e.pubkey)) return false;
  if (typeof e.sig !== 'string' || !/^[0-9a-f]{128}$/.test(e.sig)) return false;
  if (!Number.isSafeInteger(e.kind) || !Number.isSafeInteger(e.created_at) || typeof e.content !== 'string' || e.content.length > MAX_CONTENT) return false;
  return Array.isArray(e.tags) && e.tags.length <= 100 && e.tags.every((t) => Array.isArray(t) && t.length <= 10 && t.every((x) => typeof x === 'string' && x.length <= 1024));
}

/**
 * A NIP-47 answer, checked strictly before it is believed: it must be for this method, and be
 * either an error (a code) or a result (an object), not both and not neither. Only an error code
 * that means "not paid" counts as not paid; anything malformed is unknown. The wallet's own
 * error text is never kept.
 */
export function readAnswer(answer: unknown, method: NwcMethod): [PaymentError, undefined] | [null, Record<string, unknown>] {
  const odd = (): [PaymentError, undefined] => [new PaymentError('The wallet sent an unexpected answer', 'unknown'), undefined];
  if (!isObject(answer) || answer.result_type !== method) return odd();
  const hasError = answer.error !== undefined && answer.error !== null;
  const hasResult = answer.result !== undefined && answer.result !== null;
  if (hasError === hasResult) return odd();
  if (hasError) {
    // Every field as NIP-47 has it (a code and a message, both text) before a refund is believed.
    if (!isObject(answer.error) || typeof answer.error.code !== 'string' || typeof answer.error.message !== 'string') return odd();
    const code = answer.error.code;
    return [UNPAID_CODES.has(code) ? new PaymentError('The wallet did not pay', 'refused', code) : new PaymentError('The wallet answered with an error', 'unknown'), undefined];
  }
  return isObject(answer.result) ? [null, answer.result] : odd();
}

/**
 * A payment's result must carry the preimage (64 hex). For an invoice it must hash to the
 * invoice's payment hash: otherwise it is not proof of this payment, and the payment is unknown.
 */
export function paidPreimage(result: Record<string, unknown>, paymentHash: string | null): string {
  const preimage = result.preimage;
  if (typeof preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(preimage)) throw new PaymentError('The wallet sent no proof of payment', 'unknown');
  if (paymentHash !== null && createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') !== paymentHash.toLowerCase()) {
    throw new PaymentError('The wallet’s proof of payment is for another payment', 'unknown');
  }
  return preimage.toLowerCase();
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

  async payKeysend(req: KeysendRequest, opts: PayOptions): Promise<{ preimage: string }> {
    const result = await this.request('pay_keysend', { amount: req.amountMsats, pubkey: req.pubkey, preimage: req.preimage, tlv_records: req.tlvRecords }, opts.stillAllowed);
    // Proof is the preimage we chose (its hash is the payment's): anything else is not proof of this payment.
    return { preimage: paidPreimage(result, createHash('sha256').update(Buffer.from(req.preimage, 'hex')).digest('hex')) };
  }

  async payInvoice(invoice: string, amountMsats: number, paymentHash: string, opts: PayOptions): Promise<{ preimage: string }> {
    const result = await this.request('pay_invoice', { invoice, amount: amountMsats }, opts.stillAllowed);
    return { preimage: paidPreimage(result, paymentHash) };
  }

  /** Each relay once, in order. A request the wallet answered (even with an error) is not retried elsewhere. */
  async request(method: NwcMethod, params: Record<string, unknown>, stillAllowed: () => boolean = () => true): Promise<Record<string, unknown>> {
    let last: Error = new PaymentError('No relay to try', 'not-sent');
    for (const url of this.#conn.relays) {
      if (!stillAllowed()) throw new PaymentError('Payments were stopped', 'not-sent', STOPPED);
      try { return await this.#viaRelay(url, method, params, stillAllowed); } catch (e) {
        last = e as Error;
        // Only a request that never left may be tried on the next relay: never pay twice.
        if (!(e instanceof PaymentError) || e.stage !== 'not-sent') throw e;
      }
    }
    throw last;
  }

  #viaRelay(url: string, method: NwcMethod, params: Record<string, unknown>, stillAllowed: () => boolean): Promise<Record<string, unknown>> {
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
        if (requestId || settled) return;
        send(['CLOSE', 'info']);
        let event: Event;
        try { event = requestEvent(conn, method, params, chooseEncryption(info), this.#now()); } catch (e) { return done(e as Error); }
        // The last moment before it goes out: still allowed? (Nothing has been sent, so not-sent.)
        if (!stillAllowed()) return done(new PaymentError('Payments were stopped', 'not-sent', STOPPED));
        requestId = event.id;
        send(['REQ', 'answer', { kinds: [23195], authors: [conn.walletPubkey], '#e': [requestId] }]);
        send(['EVENT', event]);
      };
      try { socket = this.#socket(url); } catch { done(lost('The relay connection failed')); return; }
      socket.onopen = () => {
        send(['REQ', 'info', { kinds: [13194], authors: [conn.walletPubkey], limit: 1 }]);
        // A relay that never says it has sent the info event: ask anyway, a little later (only once open).
        noEose = setTimeout(() => { if (!settled && !requestId) ask(); }, 3000);
      };
      socket.onerror = () => done(lost('The relay connection failed'));
      socket.onclose = () => done(lost('The relay closed the connection'));
      socket.onmessage = (ev) => {
        // Nothing a relay sends can throw out of here: after the request went out, anything that
        // can't be read is unknown (it may have paid); before, it is ignored.
        try { onMessage(ev); } catch { if (requestId) done(new PaymentError('The relay sent something that could not be read', 'unknown')); }
      };
      const onMessage = (ev: { data: unknown }) => {
        if (typeof ev.data !== 'string' || ev.data.length > MAX_CONTENT * 2) return;
        let msg: unknown;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!Array.isArray(msg)) return;
        const [type, sub, payload] = msg as [unknown, unknown, unknown];
        if (type === 'EVENT' && sub === 'info' && !requestId) {
          if (isEventShape(payload) && payload.kind === 13194 && payload.pubkey === conn.walletPubkey && verifyEvent(payload)) info = payload;
        } else if (type === 'EOSE' && sub === 'info' && !requestId) {
          ask();
        } else if (type === 'OK' && sub === requestId && requestId && msg[2] === false) {
          // The relay says no, but it had the request: it can't be proved that no wallet saw it.
          done(new PaymentError('The relay would not pass the request on', 'unknown'));
        } else if (type === 'EVENT' && sub === 'answer' && requestId) {
          if (!isEventShape(payload)) return done(new PaymentError('The wallet sent an answer that could not be read', 'unknown'));
          const e = payload;
          if (e.kind !== 23195 || e.pubkey !== conn.walletPubkey || !e.tags.some((t) => t[0] === 'e' && t[1] === requestId) || !verifyEvent(e)) return;
          let answer: unknown;
          try { answer = JSON.parse(decrypt(conn, e.content)); } catch { return done(new PaymentError('The wallet sent an answer that could not be read', 'unknown')); }
          const [error, result] = readAnswer(answer, method);
          // "Not paid" is believed only from an answer tied to this request alone: exactly one
          // `e` tag, this request's. Anything else may be about another request: unknown.
          const eTags = e.tags.filter((t) => t[0] === 'e');
          if (error?.definite && !(eTags.length === 1 && eTags[0]![1] === requestId)) return done(new PaymentError('The wallet’s answer was not clearly about this payment', 'unknown'));
          done(error, result);
        }
      };
    });
  }
}
