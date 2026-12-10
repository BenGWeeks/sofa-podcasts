/** The app's own model of shows and episodes, built from RSS feeds (feed/parse.ts). */
import type { ValueBlock } from './value.ts';

export interface Show {
  /** The feed URL as subscribed: the show's identity in this app. */
  key: string;
  feedUrl: string;
  title: string;
  author: string;
  image: string;
  description: string;
  link: string;
  podcastGuid?: string;
  /**
   * The feed's own identity when this copy was fetched: the https address it was finally read
   * from (after redirects) and its `podcast:guid`, if it has one. A boost pays only from a feed
   * read again from that same address (and with that guid): never another show's.
   */
  finalUrl?: string;
  feedGuid?: string;
  /**
   * The feed's identity when the show was first read (or first read by this version), never
   * changed by a refresh: every episode copy takes its identity from this.
   */
  pinned?: SavedFeed;
  /** A later read came from another address, or with another podcast:guid: tips are off for it. */
  moved?: true;
  /** podcast:medium (podcast, music, video, audiobook…). */
  medium?: string;
  value?: ValueBlock;
}

export interface TranscriptLink {
  url: string;
  type: string;
  language?: string;
}

export interface Episode {
  /** showKey + '\u0001' + guid: unique across the library. */
  id: string;
  showKey: string;
  guid: string;
  title: string;
  /** Plain text, no HTML. */
  description: string;
  /** Milliseconds since the epoch (0 when unknown). */
  pubDate: number;
  /** Seconds (0 when unknown). */
  duration: number;
  enclosure: { url: string; type: string; length: number };
  image: string;
  link: string;
  chaptersUrl?: string;
  transcripts: TranscriptLink[];
  value?: ValueBlock;
  season?: number;
  episode?: number;
  isVideo: boolean;
  /**
   * The feed this copy was read from (its show's finalUrl and feedGuid then). Kept with the
   * episode, so a copy in the queue or the player still knows it after the show has moved.
   */
  feed?: SavedFeed;
}

/** A feed's identity: the https address it was finally read from (after redirects), and its podcast:guid. */
export interface SavedFeed { finalUrl?: string; feedGuid?: string }

export interface Progress {
  /** Seconds into the episode. */
  position: number;
  duration: number;
  played: boolean;
  updatedAt: number;
}

export interface Chapter {
  startTime: number;
  endTime?: number;
  title: string;
  img?: string;
  url?: string;
  /** false: a chapter that only changes the art, not shown in the list. */
  toc: boolean;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
  speaker?: string;
}
