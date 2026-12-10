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
   * What this read of the feed said of its identity: the https address it was finally read from
   * (after redirects) and its strict `podcast:guid`, if it has one. The show's identity itself is
   * pinned apart from this, in the library (Library.pins): a read only adds to it or marks it moved.
   */
  finalUrl?: string;
  feedGuid?: string;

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
  /** Saved by earlier test versions: what this copy's read said of the feed. Only an upgrade reads it. */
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
