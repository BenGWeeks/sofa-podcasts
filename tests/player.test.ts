import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryKV } from '../src/lib/kv.ts';
import { Library } from '../src/lib/library/library.svelte.ts';
import { Player } from '../src/lib/player/player.svelte.ts';
import type { Episode } from '../src/lib/types.ts';
import { FakeMedia } from './fake-media.ts';

const episode = (id: string): Episode => ({ id, showKey: 's', guid: id, title: id, description: '', pubDate: 0, duration: 3600, enclosure: { url: `https://example.com/${id}.mp3`, type: 'audio/mpeg', length: 1 }, image: '', link: '', transcripts: [], isVideo: false });
const half = { position: 1800, duration: 3600, played: false, updatedAt: 1 };

let media: FakeMedia, library: Library, player: Player;
const session = { metadata: null as unknown, playbackState: 'none', setActionHandler: () => undefined, setPositionState: () => undefined };
function fresh() {
  media = new FakeMedia();
  player = new Player(library);
  player.attach(media as unknown as HTMLMediaElement);
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('MediaMetadata', class { constructor(init: object) { Object.assign(this, init); } });
  Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true });
  library = new Library(memoryKV());
  fresh();
});

describe('where you left off', () => {
  it('resumes there once the audio has loaded', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    expect(player.position).toBe(1797);
    media.at(0); // browsers report 0 while loading
    expect(player.position).toBe(1797);
    media.loaded();
    expect(media.currentTime).toBe(1797);
  });

  it.each(['switch', 'stop', 'pause', 'fail'])('is not lost if it never loads (%s)', async (how) => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    if (how === 'switch') await player.play(episode('b'));
    if (how === 'stop') player.stop();
    if (how === 'pause') player.pause();
    if (how === 'fail') media.fail();
    expect(library.progress.a!.position).toBe(1800);
  });

  it('an episode that never loaded does not move the next one', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    await player.play(episode('b'));
    media.loaded();
    expect(media.currentTime).toBe(0);
  });

  it('skipping while it loads moves the starting place', async () => {
    library.progress.a = { ...half };
    await player.play(episode('a'));
    player.skip(30);
    media.loaded();
    expect(media.currentTime).toBe(1827);
  });

  it('a finished episode heard again resumes too', async () => {
    await player.play(episode('a'));
    media.loaded();
    media.at(3600);
    media.fire('ended');
    await vi.waitFor(() => expect(player.episode).toBeNull());
    await new Promise((r) => setTimeout(r, 0));
    await player.play(episode('a'));
    expect(player.position).toBe(0);
    media.loaded();
    media.at(600);
    player.stop();
    expect(library.progress.a!.played).toBe(true);
    await player.play(episode('a'));
    expect(player.position).toBe(597);
  });
});

describe('when an episode cannot be played', () => {
  it('says so, tells Sofa it is not playing, and Play loads it again at the same place', async () => {
    await player.play(episode('a'));
    media.loaded();
    media.at(900);
    media.fail();
    expect(player.error).not.toBe('');
    expect(player.playing).toBe(false);
    expect(session.playbackState).toBe('paused');
    expect(library.progress.a!.position).toBe(900);
    player.toggle();
    await Promise.resolve();
    expect(media.loads).toHaveLength(2);
    expect(player.error).toBe('');
    media.loaded();
    expect(media.currentTime).toBe(900);
    expect(player.playing).toBe(true);
    expect(session.playbackState).toBe('playing');
  });

  it('the next in Up next can be played instead', async () => {
    library.addToQueue(episode('b'));
    await player.play(episode('a'));
    media.fail();
    expect(await player.playNextInQueue()).toBe(true);
    expect(player.episode!.id).toBe('b');
    expect(player.error).toBe('');
  });

  it('stopping clears it, and unloading is not an error', async () => {
    await player.play(episode('a'));
    media.fail();
    player.stop();
    media.fail();
    expect(player.error).toBe('');
    expect(session.playbackState).toBe('none');
  });
});

describe('speed', () => {
  it('is kept across episodes and restarts', async () => {
    player.setRate(1.5);
    fresh();
    expect(player.rate).toBe(1.5);
    await player.play(episode('a'));
    expect(media.playbackRate).toBe(1.5);
    localStorage.setItem('sofa-podcasts:speed', '99');
    fresh();
    expect(player.rate).toBe(1);
  });
});

it('at the end, plays the next in Up next', async () => {
  library.addToQueue(episode('b'));
  await player.play(episode('a'));
  media.loaded();
  media.at(3600);
  media.fire('ended');
  await vi.waitFor(() => expect(player.episode!.id).toBe('b'));
  expect(library.progress.a!.played).toBe(true);
  expect(library.queue.map((e) => e.id)).toEqual(['b']); // it has not played yet
  media.loaded();
  expect(library.queue).toHaveLength(0);
});

describe('Up next', () => {
  const queued = () => library.queue.map((e) => e.id);
  it('keeps an episode that would not play, until it plays or is skipped', async () => {
    for (const id of ['b', 'c', 'd']) library.addToQueue(episode(id));
    await player.play(episode('b')); // Play in the list
    media.fail();
    expect(queued()).toEqual(['b', 'c', 'd']);
    await player.resume(); // Play again, and now it does
    media.loaded();
    expect(queued()).toEqual(['c', 'd']);
    await player.play(episode('c'));
    media.fail();
    await player.playNextInQueue(); // skipped
    expect(player.episode!.id).toBe('d');
    expect(queued()).toEqual(['d']);
    player.stop();
    expect(queued()).toEqual(['d']);
  });

  it('plays, and tries again with, the address the feed has now', async () => {
    const at = (n: number) => ({ ...episode('a'), enclosure: { ...episode('a').enclosure, url: `https://example.com/a.mp3?expires=${n}` } });
    const show = { key: 's', feedUrl: 's', title: 'S', author: '', image: '', description: '', link: '' };
    let n = 1;
    library = new Library(memoryKV(), async () => ({ show, episodes: [at(n)] }));
    fresh();
    await library.subscribe({ show, episodes: [at(1)] });
    library.addToQueue(at(1));
    const old = library.queue[0]!;
    n = 2;
    await library.refreshAll();
    expect(library.queue[0]!.enclosure.url).toContain('expires=2');
    await player.play(old); // whatever the button was drawn with
    expect(media.src).toContain('expires=2');
    media.fail();
    n = 3;
    await library.refreshAll();
    await player.resume();
    expect(media.src).toContain('expires=3');
  });
});

describe('paused', () => {
  const start = async () => { await player.play(episode('a')); media.loaded(); media.at(1200); player.pause(); };
  it('a seek is saved when it has finished', async () => {
    await start();
    expect(library.progress.a!.position).toBe(1200);
    player.seekTo(2400);
    media.sought();
    expect(library.progress.a!.position).toBe(2400);
  });

  it('when the page is hidden, the real position is saved, but nothing that has not changed', async () => {
    await start();
    player.seekTo(2400);
    media.fire('timeupdate');
    expect(library.progress.a!.position).toBe(1200);
    player.saveNow();
    expect(library.progress.a!.position).toBe(2400);
    library.markPlayed(episode('a'), false); // “Mark unplayed” meanwhile starts it afresh
    player.saveNow();
    expect(library.progress.a!.position).toBe(0);
  });
});

describe('an id corrected while it plays (GPT’s replay)', () => {
  it.each([
    ['Tuesday then gets its own guid, on the same address: it moves, and 120 is saved under it', 'https://example.com/latest.mp3', true],
    ['GPT’s replay: Tuesday moves to an archive address with its guid: nothing moves, and 120 is saved under the id it is held by', 'https://example.com/archive/tue.mp3', false],
  ] as const)('Monday’s old address reused by Tuesday, later corrected (%s); Monday stays at 180', async (_, tueAudio, moves) => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const FEED = 'https://feeds.example.com/news', LATEST = 'https://example.com/latest.mp3';
    const on = (day: number) => `<pubDate>${new Date(Date.UTC(2026, 0, day, 6)).toUTCString()}</pubDate>`;
    const item = (title: string, audio: string, day: number, guid?: string) => `<item><title>${title}</title>${on(day)}<enclosure url="${audio}" type="audio/mpeg" length="1"/>${guid ? `<guid>${guid}</guid>` : ''}</item>`;
    const rss = (items: string) => `<rss version="2.0"><channel><title>News</title>${items}</channel></rss>`;
    let xml = rss(item('Monday', LATEST, 5)); // Monday, no guid: its id is latest.mp3
    library = new Library(memoryKV(), async () => parseFeed(xml, FEED));
    fresh();
    const monOld = (await library.openShow(FEED)).episodes[0]!;
    library.updateProgress(monOld, 180, 3600);
    xml = rss(item('Monday', LATEST, 5, 'mon')); // Monday's guid read: moved
    await library.openShow(FEED);
    const MON = `${FEED}\u0001mon`;
    expect(library.progress[MON]?.position).toBe(180);
    xml = rss(item('Tuesday', LATEST, 6) + item('Monday', 'https://example.com/archive/mon.mp3', 5, 'mon')); // Tuesday, no guid, on latest.mp3
    const tuesday = (await library.openShow(FEED)).episodes.find((e) => e.title === 'Tuesday')!;
    expect(tuesday.id).toBe(monOld.id);
    await player.play(tuesday);
    media.loaded(3600);
    media.at(40);
    player.pause();
    expect(library.progress[tuesday.id]?.position).toBe(40);
    xml = rss(item('Tuesday', tueAudio, 6, 'tue') + item('Monday', 'https://example.com/archive/mon.mp3', 5, 'mon'));
    await library.openShow(FEED);
    const TUE = `${FEED}\u0001tue`;
    expect(player.episode?.id).toBe(moves ? TUE : tuesday.id);
    await media.play();
    media.at(120);
    player.pause();
    expect(library.progress[MON]).toMatchObject({ position: 180 }); // never Tuesday's
    expect(library.progress[moves ? TUE : tuesday.id]?.position).toBe(120);
    if (moves) expect(library.progress[tuesday.id]).toBeUndefined();
    else expect(library.progress[TUE]).toBeUndefined();
  });

  it('nothing saved for it yet: played, the feed read again while it loads, paused at 240; after a restart arts-42 resumes at 240', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const FEED = 'https://feeds.example.com/arts', AUDIO = 'https://example.com/42.mp3';
    const rss = `<rss version="2.0"><channel><title>Arts</title><item><title>Forty-two</title><pubDate>Mon, 05 Jan 2026 06:00:00 GMT</pubDate><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/><guid>arts-42</guid></item></channel></rss>`;
    let read = () => { const p = parseFeed(rss, FEED); p.episodes = p.episodes.map((e) => ({ ...e, guid: AUDIO, id: `${FEED}\u0001${AUDIO}` })); return p; };
    const kv = memoryKV();
    library = new Library(kv, async () => read());
    fresh();
    const old = (await library.openShow(FEED)).episodes[0]!;
    await player.play(old); // no progress, no Up next, no Continue listening yet
    read = () => parseFeed(rss, FEED);
    await library.openShow(FEED); // while it loads
    const now = `${FEED}\u0001arts-42`;
    expect(player.episode?.id).toBe(now);
    media.loaded(3600);
    media.at(240);
    player.pause();
    await library.flush();
    expect(library.progress[old.id]).toBeUndefined();
    // A restart: the library as saved; arts-42 from the show page.
    library = new Library(kv, async () => read());
    await library.load();
    fresh();
    const episode = (await library.openShow(FEED)).episodes[0]!;
    expect(episode.id).toBe(now);
    expect(library.progress[now]?.position).toBe(240);
    await player.play(episode);
    media.loaded(3600);
    expect(media.currentTime).toBeGreaterThan(230); // resumed there (a little before), not from the start
  });

  it('playing at 190, the feed read again finds its guid, paused at 240: one Continue listening entry, at 240, under the new id', async () => {
    const { parseFeed } = await import('../src/lib/feed/parse.ts');
    const FEED = 'https://feeds.example.com/arts', AUDIO = 'https://example.com/42.mp3';
    const rss = `<rss version="2.0"><channel><title>Arts</title><item><title>Forty-two</title><pubDate>Mon, 05 Jan 2026 06:00:00 GMT</pubDate><enclosure url="${AUDIO}" type="audio/mpeg" length="1"/><guid>arts-42</guid></item></channel></rss>`;
    // As an earlier version read it: no guid found, so the audio address was its id.
    let read = () => { const p = parseFeed(rss, FEED); p.episodes = p.episodes.map((e) => ({ ...e, guid: AUDIO, id: `${FEED}\u0001${AUDIO}` })); return p; };
    library = new Library(memoryKV(), async () => read());
    fresh();
    const old = (await library.openShow(FEED)).episodes[0]!;
    await player.play(old);
    media.loaded(3600);
    media.at(190);
    expect(library.progress[old.id]?.position).toBe(190);
    read = () => parseFeed(rss, FEED);
    await library.openShow(FEED);
    const now = `${FEED}\u0001arts-42`;
    expect(player.episode?.id).toBe(now); // held by the new id now
    expect(media.loads).toHaveLength(1); // and still playing: not loaded again
    media.at(240);
    player.pause();
    expect(library.progress[now]?.position).toBe(240);
    expect(library.progress[old.id]).toBeUndefined();
    expect(library.continueListening.map((e) => [e.id, library.progress[e.id]?.position])).toEqual([[now, 240]]);
  });
});
