import { describe, expect, it } from 'vitest';
import { parseFeed } from '../src/lib/feed/parse.ts';
import { publicGuid, publicLink, publicShowGuid } from '../src/lib/public-links.ts';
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

  it('not a web page, an id or a show id that carries the listener’s token', () => {
    const token = 'a81f3c9e77d04b52';
    const paid = (feed: string, audio: string) => parseFeed(`<rss version="2.0"><channel><title>Paid</title><item><title>One</title><guid>x</guid><enclosure url="${audio}" type="audio/mpeg" length="1"/></item></channel></rss>`, feed);
    for (const [feed, audio] of [[`https://paid.example/feed?auth=${token}`, 'https://cdn.example/1.mp3'], ['https://paid.example/feed', `https://cdn.example/1.mp3?t=${token}`], [`https://paid.example/rss/${token}/feed.xml`, 'https://cdn.example/1.mp3']] as const) {
      const { show: s, episodes: [e] } = paid(feed, audio);
      const site = { ...s, link: 'https://paid.example/' };
      for (const link of [`https://paid.example/e/1?member=${token}`, `https://paid.example/${token}/1`, `https://paid.example/e/1#${token}`]) expect(publicLink({ ...e!, link }, site), link).toBe('https://paid.example/');
      expect(publicGuid({ ...e!, guid: `e1-${token}` }, s)).toBeUndefined();
      expect(publicLink({ ...e!, link: 'https://paid.example/e/1' }, s)).toBe('https://paid.example/e/1');
    }
  });

  it('no page whose address could be the listener’s own, whatever the feed’s addresses look like', () => {
    const site = { ...show, key: 'https://free.example/feed', feedUrl: 'https://free.example/feed', link: 'https://free.example/show' } as Show;
    const free = ep({ showKey: site.key, enclosure: { url: 'https://cdn.example/1.mp3', type: 'audio/mpeg', length: 1 } });
    for (const link of ['https://paid.example/listen?token=abc', 'https://paid.example/listen?e=1', 'https://paid.example/listen?', 'https://paid.example/listen#a1', 'https://me@paid.example/listen', 'http://paid.example/listen',
      'https://paid.example/listen/a81f3c9e77d04b52', 'https://paid.example/u-a81f3c9e77d04b52/1', 'https://paid.example/917393e3-1b1e-5cef-ace4-edaa54e1f810/1']) {
      expect(publicLink({ ...free, link }, site), link).toBe('https://free.example/show');
      expect(publicLink({ ...free, link }, { ...site, link }), link).toBeUndefined();
      expect(publicGuid({ ...free, guid: link }, site), link).toBeUndefined();
    }
    for (const link of ['https://free.example/episodes/277-x402-and-the-long-road-home-2026', 'https://free.example/2026/12/10/episode-12.html', 'https://www.podpage.com/podcasting-20/x402-bitch/']) expect(publicLink({ ...free, link }, site)).toBe(link);
  });

  it('ordinary words the addresses share do not count as a token', () => {
    const { show: s, episodes: [e] } = parseFeed('<rss version="2.0"><channel><title>Free</title><item><title>One</title><guid>x</guid><enclosure url="https://free.example/audio/the-first-episode.mp3?source=feed" type="audio/mpeg" length="1"/></item></channel></rss>', 'https://free.example/my-very-long-show-2/?feed=podcast');
    expect(publicLink({ ...e!, link: 'https://free.example/my-very-long-show-2/podcast/feed-1' }, s)).toBe('https://free.example/my-very-long-show-2/podcast/feed-1');
  });

  it('a show id only if it is a UUID, as the standard says', () => {
    const guid = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
    expect(publicShowGuid(episodes[0]!, { ...show, podcastGuid: guid })).toBe(guid);
    for (const podcastGuid of [FEED, 'https://paid.example/x', 'listener-42', `${guid}?x`, '']) expect(publicShowGuid(episodes[0]!, { ...show, podcastGuid })).toBeUndefined();
    expect(publicShowGuid(episodes[0]!, { ...show, key: `https://paid.example/${guid}/feed`, podcastGuid: guid })).toBeUndefined();
  });
});
