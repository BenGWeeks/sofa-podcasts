import type { KV } from '../src/lib/kv.ts';

/**
 * What an earlier version saved, as this build finds it after an update: the same records,
 * without this build's marks that a feed's ids were checked (it had none). Its next read of each
 * feed is the one that may correct ids made by the old parser.
 */
export async function asEarlierVersion(kv: KV): Promise<void> {
  for (const feedUrl of Object.keys(await kv.list('ids-v2:'))) await kv.del(`ids-v2:${feedUrl}`);
}
