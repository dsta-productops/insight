import type { ModeId } from "@/lib/modes/registry";

export type TranscriptionProvider = "local" | "groq" | "openai";

export type SessionStatus = "live" | "transcribing" | "done" | "error";

/**
 * A speaker ID. Diarized sessions use stable per-session IDs ("spk_0",
 * "spk_1", …) resolved to display names through `TranscriptDoc.speakers`.
 * Sessions labeled by the older text-only two-speaker pass keep the literal
 * IDs "researcher" / "participant" — still valid, resolved the same way.
 */
export type Speaker = string;

export type SpeakerRole = "researcher" | "participant" | "other";

/** One entry in a transcript's speaker table. */
export interface SpeakerInfo {
  id: Speaker;
  /** Display name the reviewer gave this speaker; absent = default "Speaker N". */
  name?: string;
  role?: SpeakerRole;
}

export interface TranscriptSegment {
  /** seconds */
  start: number;
  /** seconds */
  end: number;
  text: string;
  /** Filled by the post-session speaker-labeling pass. */
  speaker?: Speaker;
  /**
   * Set on the pieces produced when labeling splits one transcribed segment at a
   * speaker change; pieces of the same original segment share the value, so a
   * re-label can merge them back first (otherwise splits would accumulate).
   */
  splitId?: string;
  /**
   * Stable line ID, so edits can address a line even after splits/merges shift
   * positions. Assigned lazily (see `ensureSegmentIds`); absent on old files.
   */
  id?: string;
  /** The reviewer changed this line's text by hand. */
  edited?: boolean;
  /** The reviewer picked this line's speaker by hand. */
  speakerLocked?: boolean;
  /**
   * How clearly the voice matched the assigned speaker over the other speakers
   * (cosine margin to the nearest other speaker; 0 = no better than another
   * speaker, higher = clearer). Set by voice labeling; absent otherwise. Lines
   * with a low margin are offered for review.
   */
  speakerMargin?: number;
  /** The reviewer confirmed this line's speaker is right (dismisses the review flag). */
  reviewed?: boolean;
}

export interface SessionMeta {
  id: string;
  title: string;
  filename: string;
  uploadedAt: string;
  status: SessionStatus;
  provider: TranscriptionProvider;
  /** Conversation mode driving the coach's framing/behavior. Absent = user-research (legacy sessions). */
  mode?: ModeId;
  durationSec?: number;
  error?: string;
}

/**
 * Structured transcript document — the export shape kept deliberately
 * simple/structured so it could later be filed into CLARA.
 */
export interface TranscriptDoc {
  sessionId: string;
  createdAt: string;
  provider: TranscriptionProvider;
  segments: TranscriptSegment[];
  /** ISO timestamp of the last speaker-labeling pass, if any. */
  labeledAt?: string;
  /** How the labels were produced: voice-based diarization, or the text-only two-speaker fallback. */
  labelMethod?: "diarized" | "text";
  /** Speaker table: names and roles for every speaker ID used in `segments`. */
  speakers?: SpeakerInfo[];
}
