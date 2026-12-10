// @vitest-environment node
// scripts/check-build.mjs against small made-up builds: it follows the page's own entry.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const QR_APP = 'fetch("/api/qr/invoice");fetch("/api/qr/paid");fetch("/api/payment-details");"Show QR code for "';
let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A build with this index.html and assets; the scan's exit code and what it said. */
function scan(html: string, assets: Record<string, string>): { code: number; out: string } {
  dir = mkdtempSync(join(tmpdir(), 'sofa-dist-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), html);
  for (const [name, text] of Object.entries(assets)) writeFileSync(join(dir, 'assets', name), text);
  try {
    const out = execFileSync(process.execPath, ['scripts/check-build.mjs'], { env: { ...process.env, SOFA_DIST: dir }, encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stderr: string };
    return { code: err.status, out: err.stderr };
  }
}
const page = (head: string) => `<!doctype html><html><head>${head}</head><body><div id="app"></div></body></html>`;

describe('the build scan', () => {
  it('passes the app index.html loads, with the QR paths reachable from it', () => {
    expect(scan(page('<script type="module" crossorigin src="/assets/index-a.js"></script>'), { 'index-a.js': `import "./boost-b.js";`, 'boost-b.js': QR_APP })).toMatchObject({ code: 0 });
  });

  it('a commented-out entry loads nothing: it fails', () => {
    const got = scan(page('<!-- <script type="module" crossorigin src="/assets/index-a.js"></script> -->'), { 'index-a.js': QR_APP });
    expect(got.code).toBe(1);
    expect(got.out).toContain('dist/index.html loads no app');
  });

  it('QR code only in a file the entry never loads: it fails', () => {
    const got = scan(page('<script type="module" src="/assets/index-a.js"></script>'), { 'index-a.js': 'console.log(1)', 'stray.js': QR_APP });
    expect(got.code).toBe(1);
    expect(got.out).toContain('lacks "/api/qr/invoice"');
  });

  it('a wallet string anywhere in the build: it fails', () => {
    const got = scan(page('<script type="module" src="/assets/index-a.js"></script>'), { 'index-a.js': QR_APP, 'old.js': '"/api/wallet"' });
    expect(got.code).toBe(1);
    expect(got.out).toContain('holds "/api/wallet"');
  });
});
