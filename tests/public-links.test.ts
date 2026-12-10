import { describe, expect, it } from 'vitest';
import { parseFeed } from '../src/lib/feed/parse.ts';
import { publicGuid, publicLink } from '../src/lib/public-links.ts';
import type { Episode, Show } from '../src/lib/types.ts';

const FEED = 'https://paid.example/feed?token=SECRET';
const AUDIO = 'https://paid.example/1.mp3?token=SECRET';
const { show, episodes } = parseFeed(`<rss version="2.0"><channel><title>Paid</title><item><title>One</title><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/></item></channel></rss>`, FEED);
const ep = (extra: Partial<Episode>): Episode => ({ ...episodes[0]!, ...extra });

describe('what may be posted about a paid feed’s episode', () => {
  it('nothing, if all it has is its private addresses', () => {
    expect(publicLink(episodes[0]!, show)).toBeUndefined();
    expect(publicLink(ep({ link: AUDIO }), { ...show, link: FEED } as Show)).toBeUndefined();
    expect(publicLink(ep({ link: 'https://me:pw@paid.example/1' }), show)).toBeUndefined();
    expect(episodes[0]!.guid).toBe(AUDIO); // the fallback that must not be posted as the episode's id
    expect(publicGuid(episodes[0]!)).toBeUndefined();
    expect(publicGuid(ep({ guid: 'https://paid.example/e/1?auth=SECRET' }))).toBeUndefined();
  });

  it('its web page, or the show’s, and an ordinary id', () => {
    expect(publicLink(ep({ link: 'https://paid.example/e/1' }), show)).toBe('https://paid.example/e/1');
    expect(publicLink(ep({ link: AUDIO }), { ...show, link: 'https://paid.example/' })).toBe('https://paid.example/');
    expect(publicGuid(ep({ guid: 'abc-123' }))).toBe('abc-123');
    expect(publicGuid(ep({ guid: 'https://paid.example/e/1' }))).toBe('https://paid.example/e/1');
  });
});
