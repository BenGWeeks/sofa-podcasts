// A normal week with the real library, player and feed reader: one new episode a day in every
// feed, old ones dropped, audio addresses that expire overnight, the TV off and on again. Only the
// media element, the network and the clock are pretend.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseFeed } from '../src/lib/feed/parse.ts';
import { memoryKV } from '../src/lib/kv.ts';
import { Library } from '../src/lib/library/library.svelte.ts';
import { Player } from '../src/lib/player/player.svelte.ts';
import { FakeMedia } from './fake-media.ts';

const DAY = 86_400_000, MONDAY = Date.UTC(2026, 11, 7, 18), KEEPS = 3;
const NEWS = 'https://news.example/feed', TALK = 'https://talk.example/feed', LOOKED = 'https://looked.example/feed';
const today = () => Math.floor((Date.now() - MONDAY) / DAY) + 1;

/** Each feed keeps its last three episodes. News has the same audio address every day; the others sign theirs for one day. */
function rss(feed: string): string {
  const items = Array.from({ length: KEEPS }, (_, i) => today() - i).map((day) => {
    const audio = feed === NEWS ? `${feed}/latest.mp3` : `${feed}/${day}.mp3?expires=${today()}`;
    return `<item><title>Day ${day}</title><guid>${day}</guid><pubDate>${new Date(MONDAY + (day - 1) * DAY).toUTCString()}</pubDate><enclosure url="${audio}" type="audio/mpeg" length="1"/></item>`;
  });
  return `<rss version="2.0"><channel><title>${new URL(feed).hostname}</title>${items.join('')}</channel></rss>`;
}

const kv = memoryKV();
let library: Library, player: Player, media: FakeMedia, online: boolean;

beforeEach(() => {
  vi.useFakeTimers({ now: MONDAY });
  vi.stubGlobal('MediaMetadata', class {});
  online = true;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** The TV is switched on. */
async function on() {
  library = new Library(kv, async (feed) => { if (!online) throw new Error('offline'); return parseFeed(rss(feed), feed); });
  media = new FakeMedia();
  player = new Player(library);
  player.attach(media as unknown as HTMLMediaElement);
  await library.load();
  await library.refreshAll();
}
/** …and off: the page is hidden, and nothing more is heard from it. */
async function off(days = 1) {
  player.saveNow();
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + days * DAY);
}
/** The host answers, if the address has not expired. */
function load(): boolean {
  const expires = new URL(media.src).searchParams.get('expires');
  if (expires && Number(expires) !== today()) { media.fail(); return false; }
  media.loaded();
  return true;
}
const episode = (feed: string, day: number) => library.episodes[feed]!.find((e) => e.guid === String(day))!;
const name = (e: { showKey: string; guid: string }) => `${new URL(e.showKey).hostname.split('.')[0]} ${e.guid}`;
const places = () => Object.fromEntries(library.continueListening.map((e) => [name(e), Math.round(library.progress[e.id]!.position)]));
const queue = () => library.queue.map(name);
/** Listen on for this many seconds, the clock running too. */
async function listen(seconds: number) {
  for (let s = 0; s < seconds; s += 60) { vi.setSystemTime(Date.now() + 60_000); media.at(media.currentTime + Math.min(60, seconds - s)); }
  await vi.advanceTimersByTimeAsync(1500);
}

it('a normal week: every part-heard episode is still there, at the right place', async () => {
  // Monday: half of the talk, stopped with Pause. One from a show only looked at. Two for later.
  await on();
  for (const feed of [NEWS, TALK]) await library.subscribe(parseFeed(rss(feed), feed));
  await library.openShow(LOOKED);
  await player.play(episode(TALK, 1));
  expect(load()).toBe(true);
  await listen(1200);
  player.pause();
  await player.play(episode(LOOKED, 1));
  load();
  await listen(600);
  library.addToQueue(episode(TALK, 0));
  library.addToQueue(episode(LOOKED, 0));
  library.addToQueue(episode(TALK, -1));
  await off();

  // Tuesday: the news, to the end; then Up next goes on by itself, with today's address.
  await on();
  await player.play(episode(NEWS, 2));
  load();
  await listen(3595);
  media.fire('ended');
  await vi.advanceTimersByTimeAsync(0);
  expect(name(player.episode!)).toBe('talk 0');
  expect(queue()).toEqual(['talk 0', 'looked 0', 'talk -1']); // until it really plays
  expect(load()).toBe(true);
  expect(queue()).toEqual(['looked 0', 'talk -1']);
  await listen(300);
  player.pause();
  player.seekTo(2000); // on, while paused
  media.sought();
  await off();

  // Wednesday: no network. Then today's bulletin is new, though its address is yesterday's.
  online = false;
  await on();
  expect(places()).toEqual({ 'talk 1': 1200, 'looked 1': 600, 'talk 0': 2000 });
  online = true;
  await library.refreshAll();
  expect(library.progress[episode(NEWS, 3).id]).toBeUndefined();
  expect(library.progress[episode(NEWS, 2).id]!.played).toBe(true);
  await player.play(episode(NEWS, 3));
  load();
  await listen(120);
  player.pause();
  player.seekTo(900); // the TV goes off before the player says it got there
  media.currentTime = 900;
  await off();

  // Thursday: Monday's talk has left its feed. Up next has an episode whose address has expired.
  await on();
  expect(episode(TALK, 1)).toBeUndefined();
  await player.play(library.queue[0]!);
  expect(load()).toBe(false);
  expect(queue()).toEqual(['looked 0', 'talk -1']); // not lost
  await library.openShow(LOOKED); // a look at the show; this one has gone from it
  await player.playNextInQueue(); // skipped
  expect(queue()).toEqual(['talk -1']);
  player.stop();
  await off(2);

  // Saturday: on with the episode that only the app still has, from the list on Home.
  await on();
  expect(places()).toEqual({ 'talk 1': 1200, 'looked 1': 600, 'talk 0': 2000, 'news 3': 900 });
  await player.play(episode(TALK, 6));
  load();
  await listen(60);
  await player.play(library.continueListening.find((e) => name(e) === 'news 3')!); // another chosen while it plays
  load();
  expect(media.currentTime).toBe(897);
  await listen(303);
  await off();

  // Sunday: every one of them, where it was left.
  await on();
  await library.refreshAll();
  expect(places()).toEqual({ 'talk 1': 1200, 'looked 1': 600, 'talk 0': 2000, 'news 3': 1200, 'talk 6': 60 });
  expect(library.continueListening.map((e) => library.show(e.showKey)?.title)).not.toContain(undefined);
  expect(queue()).toEqual(['talk -1']);
  expect(library.newEpisodes.map(name)).toEqual(expect.arrayContaining(['news 7', 'talk 7']));
});
