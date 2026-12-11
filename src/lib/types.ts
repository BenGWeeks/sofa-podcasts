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
  /** podcast:medium (podcast, music, video, audiobook…). */
  medium?: string;
  value?: ValueBlock;
  /** podcast:socialInteract protocol="disabled" for the whole show: no comments. */
  commentsOff?: true;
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
  /**
   * true: the feed gave it no title, `title` is our placeholder (UNTITLED_EPISODE), not the
   * publisher's. false: a real title (said outright only when it is the placeholder's words).
   * Not there: a real title, or a record saved before the flag (see realTitle).
   */
  untitled?: boolean;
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
  /** podcast:socialInteract protocol="nostr": the uri of the publisher's root note for comments. */
  nostrThread?: string;
  /** podcast:socialInteract protocol="disabled": the publisher turned comments off. */
  commentsOff?: true;
  transcripts: TranscriptLink[];
  value?: ValueBlock;
  season?: number;
  episode?: number;
  isVideo: boolean;
}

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
