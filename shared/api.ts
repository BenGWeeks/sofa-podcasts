/** The contract between the TV page and its small local server (server/api.ts). */

/**
 * Every request from the page carries this header. A page on another site cannot add it
 * without a CORS preflight, which the server refuses, so other sites cannot use the server.
 */
export const CLIENT_HEADER = 'x-sofa-podcasts';

export interface PodcastSummary {
  feedUrl: string;
  title: string;
  author: string;
  image: string;
  description?: string;
  podcastGuid?: string;
  /** Where the result came from. */
  source: 'podcastindex' | 'itunes';
}

export interface ServerConfig {
  discovery: 'podcastindex' | 'itunes';
  nostrRelays: string[];
  /** NWC_URL is set in .env: the page may ask for it (GET /api/wallet/env). */
  envWallet: boolean;
  /** NWC_MOCK=true: use the fake wallet. */
  mockWallet: boolean;
  /** DAILY_BUDGET_SATS from .env: the budget until Settings changes it. */
  defaultDailyBudgetSats: number;
  version: string;
}
