// @vitest-environment node
// Voice search against a fake Sofa: a unix socket in a temporary folder. No microphone anywhere.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../server/api.ts';
import { dictationAvailable, parseReply, sofaSocketPath } from '../server/dictate.ts';
import { loadEnv } from '../server/env.ts';

let dir: string, sofa: Server | undefined, http: HttpServer | undefined, base: string;
let requests: string[], sockets: Socket[], hungUp: number;

/** Start a fake Sofa that gives this answer (null: stays silent). */
async function fakeSofa(answer: string | null): Promise<void> {
  mkdirSync(join(dir, 'sofa-launcher'));
  sofa = createServer((s) => {
    sockets.push(s);
    s.on('error', () => undefined);
    s.on('close', () => { hungUp++; });
    s.on('data', (d) => { requests.push(d.toString()); if (answer !== null) s.end(answer); });
  });
  await new Promise<void>((r) => sofa!.listen(join(dir, 'sofa-launcher', 'control.sock'), r));
}

async function app(dictateTimeoutMs?: number): Promise<void> {
  const env = loadEnv('/nonexistent', { XDG_RUNTIME_DIR: dir, SOFA_PODCASTS_DATA: dir });
  let host = '';
  const api = createApi({ env, version: 't', allowedHosts: () => [host], dictateTimeoutMs });
  http = createHttp((req, res) => void api(req, res));
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
  base = `http://${host}`;
}

const post = (init: RequestInit = {}, path = '/api/dictate') => fetch(base + path, { method: 'POST', headers: { 'x-sofa-podcasts': '1', origin: base }, ...init });
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sofa-mic-')); requests = []; sockets = []; hungUp = 0; sofa = http = undefined; });
afterEach(() => {
  for (const s of sockets) s.destroy();
  sofa?.close();
  http?.closeAllConnections();
  http?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('voice search through Sofa', () => {
  it('sends one fixed request and returns the words, whatever the page sends', async () => {
    await fakeSofa('{"ok":true,"text":"  history of\\u0007 rome "}\n');
    await app();
    const res = await post({ body: '{"cmd":"open","appId":"evil"}' }, '/api/dictate?cmd=open&appId=evil');
    expect(await res.json()).toEqual({ ok: true, text: 'history of rome' });
    expect(requests).toEqual(['{"v":1,"cmd":"dictate","appId":"sofa-podcasts"}\n']);
  });

  it.each(['locked', 'busy', 'invalid', 'rate_limited', 'failed'])('passes on "%s" with a short message', async (code) => {
    await fakeSofa(`${JSON.stringify({ ok: false, error: code, message: 'Sofa says why' })}\n`);
    await app();
    const reply = await (await post()).json() as { message: string };
    expect(reply).toMatchObject({ ok: false, error: code });
    expect(reply.message.length).toBeGreaterThan(5);
    expect(reply.message.length).toBeLessThan(80);
    expect(requests).toHaveLength(1); // never tried again by itself
  });

  it('says nothing when the viewer stopped it, and passes on "Didn’t catch that"', () => {
    expect(parseReply('{"ok":false,"error":"failed","message":"Cancelled"}')).toEqual({ ok: false, error: 'cancelled', message: '' });
    expect(parseReply('{"ok":false,"error":"failed","message":"Didn’t catch that"}')).toEqual({ ok: false, error: 'failed', message: 'Didn’t catch that' });
  });

  it('accepts the spaces Sofa may send while it listens, and an answer in pieces', async () => {
    await fakeSofa(null);
    await app();
    const asking = post();
    await until(() => requests.length === 1);
    for (const part of ['  ', ' ', '{"ok":true,', '"text":"caf', 'é"}\n']) { sockets[0]!.write(part); await new Promise((r) => setTimeout(r, 5)); }
    expect(await (await asking).json()).toEqual({ ok: true, text: 'café' });
  });

  it.each([['in one piece', 1], ['in pieces', 4]])('refuses an answer that is too long, %s', async (_how, pieces) => {
    const line = `${JSON.stringify({ ok: true, text: 'x', more: 'y'.repeat(20_000) })}\n`;
    await fakeSofa(null);
    await app();
    const asking = post();
    await until(() => requests.length === 1);
    const size = Math.ceil(line.length / pieces);
    for (let i = 0; i < line.length; i += size) { sockets[0]!.write(line.slice(i, i + size)); await new Promise((r) => setTimeout(r, 5)); }
    expect(await (await asking).json()).toMatchObject({ ok: false, error: 'failed' });
  });

  it('anything odd is a failure, not words', () => {
    for (const odd of ['', 'x', 'null', '[]', '{"ok":"yes","text":"a"}', '{"ok":true}', '{"ok":true,"text":" "}', '{"ok":false,"error":{}}']) expect(parseReply(odd)).toMatchObject({ ok: false, error: 'failed' });
    expect(parseReply(JSON.stringify({ ok: true, text: 'a'.repeat(5000) }))).toEqual({ ok: true, text: 'a'.repeat(200) });
  });

  it('gives up when Sofa does not answer, and hangs up', async () => {
    await fakeSofa(null);
    await app(40);
    expect(await (await post()).json()).toMatchObject({ ok: false, error: 'failed' });
    await until(() => hungUp === 1);
  });

  it('hangs up on Sofa when the page gives up, and can listen again', async () => {
    await fakeSofa(null);
    await app();
    const stop = new AbortController();
    const asking = post({ signal: stop.signal }).catch((e: Error) => e.name);
    await until(() => requests.length === 1);
    // One at a time.
    expect(await (await post()).json()).toMatchObject({ ok: false, error: 'busy' });
    expect(requests).toHaveLength(1);
    stop.abort();
    expect(await asking).toBe('AbortError');
    await until(() => hungUp === 1);
    const again = new AbortController();
    void post({ signal: again.signal }).catch(() => undefined);
    await until(() => requests.length === 2);
    again.abort();
  });

  it('only our own page may ask, and only with POST', async () => {
    await fakeSofa('{"ok":true,"text":"x"}\n');
    await app();
    expect((await post({ headers: { origin: base } })).status).toBe(403);
    expect((await post({ headers: { 'x-sofa-podcasts': '1' } })).status).toBe(403); // not sent by a browser
    expect((await post({ headers: { 'x-sofa-podcasts': '1', origin: 'https://evil.example' } })).status).toBe(403);
    expect((await post({ method: 'GET' })).status).toBe(405);
    expect(requests).toEqual([]);
  });

  it('is offered only while Sofa’s socket is there', async () => {
    await app();
    const offered = async () => (await (await fetch(`${base}/api/config`, { headers: { 'x-sofa-podcasts': '1' } })).json() as { dictation: boolean }).dictation;
    expect(await offered()).toBe(false);
    expect(await (await post()).json()).toMatchObject({ ok: false, error: 'unavailable' });
    await fakeSofa(null);
    expect(await offered()).toBe(true);
    // A plain file in its place is not a socket.
    writeFileSync(join(dir, 'plain'), '');
    expect(dictationAvailable(join(dir, 'plain'))).toBe(false);
    expect(sofaSocketPath({})).toBeNull();
    expect(sofaSocketPath({ XDG_RUNTIME_DIR: 'relative' })).toBeNull();
  });
});
