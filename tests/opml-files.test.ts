// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '../server/api.ts';
import { loadEnv } from '../server/env.ts';
import { MAX_OPML_BYTES, readAtMost } from '../server/opml-files.ts';

let dir: string, folder: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sofa-opml-'));
  folder = join(dir, 'import');
  mkdirSync(join(folder, 'sub.opml'), { recursive: true });
  writeFileSync(join(folder, 'shows.opml'), '<opml/>');
  writeFileSync(join(dir, 'secret.opml'), 'secret');
  symlinkSync(join(dir, 'secret.opml'), join(folder, 'link.opml'));
  execFileSync('mkfifo', [join(folder, 'pipe.opml')]);
  writeFileSync(join(folder, 'big.opml'), Buffer.alloc(MAX_OPML_BYTES + 1));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

async function get(query: string) {
  const out = { status: 0, body: '' };
  const res = { set statusCode(v: number) { out.status = v; }, setHeader: () => undefined, end: (b?: string) => { out.body = b ?? ''; } } as unknown as ServerResponse;
  const req = { method: 'GET', url: `/api/opml/local${query}`, headers: { host: 'h', 'x-sofa-podcasts': '1' } } as unknown as IncomingMessage;
  await createApi({ env: loadEnv('/nonexistent', { SOFA_PODCASTS_DATA: dir }), version: 't', allowedHosts: () => ['h'] })(req, res);
  return out;
}

describe('the import folder', () => {
  it('lists and reads ordinary files', async () => {
    expect(JSON.parse((await get('')).body)).toEqual({ folder, files: ['big.opml', 'shows.opml'] });
    expect(await get('?name=shows.opml')).toEqual({ status: 200, body: '<opml/>' });
  });

  it.each([['missing.opml', 404], ['link.opml', 404], ['pipe.opml', 404], ['sub.opml', 404], ['big.opml', 413], ['../secret.opml', 400], ['..%2Fsecret.opml', 400]])('refuses %s in plain words, without its path in the answer or the log', async (name, status) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const got = await get(`?name=${name}`);
    expect(got.status).toBe(status);
    expect(got.body).not.toContain(dir);
    expect(got.body).not.toContain('secret');
    expect(warn.mock.calls.flat().join()).not.toContain(dir);
  });

  it('the cap holds for what is read, not for the size a file had before', () => {
    writeFileSync(join(folder, 'grown.opml'), 'x'.repeat(101));
    expect(() => readAtMost(openSync(join(folder, 'grown.opml'), 'r'), 100)).toThrow(/too big/);
    expect(readAtMost(openSync(join(folder, 'grown.opml'), 'r'), 101)).toHaveLength(101);
    expect(readAtMost(openSync(join(folder, 'shows.opml'), 'r'), 100).toString()).toBe('<opml/>');
  });

  it('is empty when there is no folder', async () => {
    rmSync(folder, { recursive: true });
    expect(JSON.parse((await get('')).body).files).toEqual([]);
  });
});
