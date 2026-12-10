/** Settings from the environment and the project's gitignored .env file. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sofaSocketPath } from './dictate.ts';
import { PAYMENTS } from '../shared/features.ts';
import { registerSecret } from './log.ts';

/** Parse a .env file: KEY=value lines, # comments, optional quotes. No interpolation. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

export interface Env {
  port: number;
  podcastIndexKey?: string;
  podcastIndexSecret?: string;
  country: string;
  nwcUrl?: string;
  nwcMock: boolean;
  dailyBudgetSats: number;
  nostrRelays: string[];
  /** Where the saved charts and OPML imports live. */
  dataDir: string;
  /** Where Sofa's control socket would be (voice search), or null. */
  sofaSocket: string | null;
}

function relays(value: string | undefined): string[] {
  const list = (value ?? 'wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net').split(',').map((s) => s.trim()).filter(Boolean);
  return [...new Set(list.filter((r) => { try { return new URL(r).protocol === 'wss:'; } catch { return false; } }))].slice(0, 6);
}

export function loadEnv(projectDir: string, base: Record<string, string | undefined> = process.env, payments = PAYMENTS): Env {
  let file: Record<string, string> = {};
  try { file = parseDotEnv(readFileSync(join(projectDir, '.env'), 'utf8')); } catch { /* no .env: fine */ }
  // Real environment variables win over the file.
  const get = (key: string): string | undefined => {
    const v = base[key] ?? file[key];
    return v && v.trim() ? v.trim() : undefined;
  };
  const env: Env = {
    port: Number(get('PORT') ?? 5177) || 5177,
    podcastIndexKey: get('PODCASTINDEX_API_KEY'),
    podcastIndexSecret: get('PODCASTINDEX_API_SECRET'),
    country: /^[a-z]{2}$/i.test(get('PODCAST_COUNTRY') ?? '') ? get('PODCAST_COUNTRY')!.toLowerCase() : 'gb',
    // Payments locked off: the wallet secret is not even read.
    nwcUrl: payments ? get('NWC_URL') : undefined,
    nwcMock: payments && (get('NWC_MOCK') === 'true' || get('NWC_MOCK') === '1'),
    dailyBudgetSats: Math.max(0, Math.min(1_000_000, Math.floor(Number(get('DAILY_BUDGET_SATS') ?? 1000) || 0))),
    nostrRelays: relays(get('NOSTR_RELAYS')),
    dataDir: get('SOFA_PODCASTS_DATA') ?? join(base.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'sofa-podcasts'),
    sofaSocket: sofaSocketPath(base),
  };
  registerSecret(env.podcastIndexSecret);
  registerSecret(env.podcastIndexKey);
  registerSecret(env.nwcUrl);
  return env;
}
