// @vitest-environment node
// The release scan (scripts/check-build.ts): scanBuild on small made-up builds, and the script
// itself, which only ever scans the repo's own dist/.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DIST, scanBuild } from '../scripts/check-build.ts';

const QR_ONLY = 'fetch("/api/qr/invoice");fetch("/api/qr/paid");fetch("/api/payment-details");"Show QR code for "';
const QR_APP = QR_ONLY + ';fetch("/api/qr/zap-target");const p=["get_public_key","sign_event:1","sign_event:9734"]';
const RELEASE = { QR_BOOSTS: true, WALLET: false, ZAPS: true };
const ZAPS_OFF = { ...RELEASE, ZAPS: false };
let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A build with this index.html and assets. */
function build(html: string, assets: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), 'sofa-dist-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), html);
  for (const [name, text] of Object.entries(assets)) writeFileSync(join(dir, 'assets', name), text);
  return dir;
}
const page = (head: string) => `<!doctype html><html><head>${head}</head><body><div id="app"></div></body></html>`;
const ENTRY = '<script type="module" crossorigin src="/assets/index-a.js"></script>';

describe('scanBuild', () => {
  it('passes the app index.html loads, with the QR paths reachable from it', () => {
    expect(scanBuild(build(page(ENTRY), { 'index-a.js': 'import "./boost-b.js";', 'boost-b.js': QR_APP }), RELEASE)).toEqual({ problems: [], loaded: 2 });
  });

  it('a commented-out entry loads nothing', () => {
    const { problems } = scanBuild(build(page(`<!-- ${ENTRY} -->`), { 'index-a.js': QR_APP }), RELEASE);
    expect(problems).toContain('index.html loads no app (no module script found in the build)');
  });

  it('QR code only in a file the entry never loads', () => {
    const { problems } = scanBuild(build(page(ENTRY), { 'index-a.js': 'console.log(1)', 'stray.js': QR_APP }), RELEASE);
    expect(problems).toContain('the app index.html loads lacks "/api/qr/invoice"');
  });

  it('a wallet string anywhere in the build', () => {
    const { problems } = scanBuild(build(page(ENTRY), { 'index-a.js': QR_APP, 'old.js': '"/api/wallet"' }), RELEASE);
    expect(problems).toContain('assets/old.js holds "/api/wallet" (WALLET is off)');
  });

  it('zaps on: the app must hold the zap target route and the zap permission', () => {
    const { problems } = scanBuild(build(page(ENTRY), { 'index-a.js': QR_ONLY + ';fetch("/api/qr/zap-target")' }), RELEASE);
    expect(problems).toEqual(['the app index.html loads lacks "sign_event:9734" (ZAPS is on)']);
    rmSync(dir, { recursive: true, force: true });
    const stray = scanBuild(build(page(ENTRY), { 'index-a.js': QR_ONLY, 'stray.js': '"/api/qr/zap-target";"sign_event:9734"' }), RELEASE);
    expect(stray.problems).toEqual(['the app index.html loads lacks "/api/qr/zap-target" (ZAPS is on)', 'the app index.html loads lacks "sign_event:9734" (ZAPS is on)']);
  });

  it('a build scanned as zaps off: no zap string anywhere (the route, the signer permission, the notices)', () => {
    const { problems } = scanBuild(build(page(ENTRY), { 'index-a.js': QR_ONLY + ';fetch("/api/qr/zap-target")' }), ZAPS_OFF);
    expect(problems).toEqual(['ZAPS must be true in this version (it is false)', 'assets/index-a.js holds "/api/qr/zap-target" (ZAPS is off)']);
    rmSync(dir, { recursive: true, force: true });
    const perms = scanBuild(build(page(ENTRY), { 'index-a.js': QR_ONLY + ';const p=["get_public_key","sign_event:1","sign_event:9734"]' }), ZAPS_OFF);
    expect(perms.problems).toContain('assets/index-a.js holds "sign_event:9734" (ZAPS is off)');
    rmSync(dir, { recursive: true, force: true });
    const hint = scanBuild(build(page(ENTRY), { 'index-a.js': QR_ONLY + ';"Optional. The podcaster sees it, and if this becomes a zap it is also public on Nostr with your account."' }), ZAPS_OFF);
    expect(hint.problems).toContain('assets/index-a.js holds "if this becomes a zap" (ZAPS is off)');
  });

  it('flags other than this release’s: QR boosts off, or the wallet on', () => {
    const ok = () => build(page(ENTRY), { 'index-a.js': QR_APP });
    expect(scanBuild(ok(), { ...RELEASE, WALLET: true }).problems).toEqual(['WALLET must be false in this version (it is true)']);
    rmSync(dir, { recursive: true, force: true });
    expect(scanBuild(ok(), { ...RELEASE, QR_BOOSTS: false }).problems).toEqual(['QR_BOOSTS must be true in this version (it is false)']);
    rmSync(dir, { recursive: true, force: true });
    expect(scanBuild(ok(), { ...RELEASE, ZAPS: false }).problems).toContain('ZAPS must be true in this version (it is false)');
  });
});

describe('the script', () => {
  it('scans the repo’s own dist/ only: a stray SOFA_DIST is ignored', () => {
    // A made-up build that fails, with a file named nowhere else: the script must not look at it.
    const elsewhere = build(page(ENTRY), { 'index-a.js': QR_APP, 'stray-sofa-dist.js': '"/api/wallet"' });
    expect(scanBuild(elsewhere, RELEASE).problems).toEqual(['assets/stray-sofa-dist.js holds "/api/wallet" (WALLET is off)']);
    const run = () => {
      try {
        return { code: 0, out: execFileSync(process.execPath, ['scripts/check-build.ts'], { env: { ...process.env, SOFA_DIST: elsewhere }, encoding: 'utf8', stdio: 'pipe' }) };
      } catch (e) { return { code: (e as { status: number }).status, out: (e as { stderr: string }).stderr }; }
    };
    const got = run();
    // Whatever the repo's own dist/ holds now, the answer is scanBuild's on it, never on `elsewhere`.
    const own = scanBuild(DIST);
    expect(got.code).toBe(own.problems.length ? 1 : 0);
    if (own.problems.length) expect(got.out.trim()).toBe(own.problems.join('\n'));
    else expect(got.out).toContain(`(${own.loaded} files loaded from index.html)`);
    expect(got.out).not.toContain('stray-sofa-dist');
  });
});
