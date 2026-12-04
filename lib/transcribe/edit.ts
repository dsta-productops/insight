import { addSpeaker, ensureSpeakers } from "./speakers";
import type { Speaker, TranscriptDoc, TranscriptSegment } from "./types";

/**
 * Reviewer edits to a transcript's lines: change text, assign speakers, split a
 * line where the voice changes, merge it back, find & replace. Pure functions
 * over a TranscriptDoc (no I/O), each returning the new doc or an `error`
 * string the API turns into a 400. Lines are addressed by stable `id`, because
 * a split or merge shifts positions.
 */

export type Edited = { doc: TranscriptDoc } | { error: string };

const MAX_TEXT = 20_000;

/**
 * Give every line a unique stable ID. Existing IDs are kept; a missing or
 * duplicated one gets "l<position>" (deterministic, so reading twice before the
 * first save yields the same IDs) or, if taken, the next free "x<n>".
 */
export function ensureSegmentIds(doc: TranscriptDoc): TranscriptDoc {
  const used = new Set<string>();
  let changed = false;
  const segments = doc.segments.map((s, i) => {
    if (s.id && !used.has(s.id)) {
      used.add(s.id);
      return s;
    }
    changed = true;
    let id = `l${i}`;
    for (let n = 1; used.has(id); n++) id = `x${i}_${n}`;
    used.add(id);
    return { ...s, id };
  });
  return changed ? { ...doc, segments } : doc;
}

/** A fresh ID not used by any line. */
function newId(segments: TranscriptSegment[]): string {
  const used = new Set(segments.map((s) => s.id));
  let max = 0;
  for (const s of segments) {
    const m = /^x(\d+)$/.exec(s.id ?? "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  for (let n = max + 1; ; n++) if (!used.has(`x${n}`)) return `x${n}`;
}

/** Whether the reviewer has hand-edited any text or speaker (a re-label would discard it). */
export function hasHandEdits(doc: TranscriptDoc): boolean {
  return doc.segments.some((s) => s.edited || s.speakerLocked);
}

/** Remove per-line state that belongs to a previous labeling (before re-labeling rebuilds the lines). */
export function stripLineState(seg: TranscriptSegment): TranscriptSegment {
  const { id: _i, edited: _e, speakerLocked: _l, reviewed: _r, speakerMargin: _m, ...rest } = seg;
  void _i; void _e; void _l; void _r; void _m;
  return rest;
}

/** Lines below this voice-match margin are offered for review (see clusterMargins for the calibration). */
export const REVIEW_MARGIN = 0.3;
/** Never flag more than this share of lines: if voices separate poorly everywhere, show only the weakest. */
const REVIEW_MAX_SHARE = 0.25;

/**
 * IDs of lines whose speaker label is worth a second look, in transcript order:
 * a low voice-match margin, not yet confirmed or assigned by hand. Capped to the
 * weakest 25 % of lines so a poorly separated recording doesn't flag everything.
 */
export function reviewFlags(doc: TranscriptDoc): string[] {
  const cand = doc.segments
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.id && s.speakerMargin !== undefined && s.speakerMargin < REVIEW_MARGIN && !s.reviewed && !s.speakerLocked);
  const cap = Math.max(1, Math.floor(doc.segments.length * REVIEW_MAX_SHARE));
  const keep = cand.length > cap ? [...cand].sort((a, b) => a.s.speakerMargin! - b.s.speakerMargin!).slice(0, cap) : cand;
  return keep.sort((a, b) => a.i - b.i).map(({ s }) => s.id!);
}

/** The reviewer confirms these lines' speakers are right. */
export function confirmLines(doc: TranscriptDoc, ids: string[]): Edited {
  const want = new Set(ids);
  if (want.size === 0 || !doc.segments.some((s) => s.id && want.has(s.id))) return { error: "No matching lines." };
  return { doc: { ...doc, segments: doc.segments.map((s) => (s.id && want.has(s.id) ? { ...s, reviewed: true } : s)) } };
}

/** Drop edit state and IDs — used after a re-label, which rebuilds the lines. */
export function clearEditState(doc: TranscriptDoc): TranscriptDoc {
  const segments = doc.segments.map((s) => {
    const { id: _id, edited: _e, speakerLocked: _l, reviewed: _r, ...rest } = s;
    void _id; void _e; void _l; void _r;
    return rest;
  });
  return ensureSegmentIds({ ...doc, segments });
}

function indexOf(doc: TranscriptDoc, id: string): number {
  return doc.segments.findIndex((s) => s.id === id);
}

export function editLine(doc: TranscriptDoc, id: string, text: string): Edited {
  const i = indexOf(doc, id);
  if (i < 0) return { error: "Line not found." };
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return { error: "A line can't be empty. Delete the words, or merge it into the previous line." };
  if (t.length > MAX_TEXT) return { error: "That line is too long." };
  if (t === doc.segments[i].text) return { doc };
  const segments = doc.segments.slice();
  segments[i] = { ...segments[i], text: t, edited: true };
  return { doc: { ...doc, segments } };
}

/** Move lines to an existing speaker. */
export function assignLines(doc: TranscriptDoc, ids: string[], to: Speaker): Edited {
  const table = ensureSpeakers(doc);
  if (!table.some((s) => s.id === to)) return { error: "Unknown speaker." };
  const want = new Set(ids);
  if (want.size === 0 || !doc.segments.some((s) => s.id && want.has(s.id))) {
    return { error: "No matching lines." };
  }
  const segments = doc.segments.map((s) =>
    s.id && want.has(s.id) ? { ...s, speaker: to, speakerLocked: true } : s,
  );
  return { doc: { ...doc, segments, speakers: table } };
}

/** Assign lines to a brand-new speaker. Returns the new speaker's ID too. */
export function assignLinesToNewSpeaker(
  doc: TranscriptDoc,
  ids: string[],
  name?: string,
): (Edited & { speaker?: Speaker }) {
  const { doc: withNew, id: speaker } = addSpeaker(doc, name);
  const r = assignLines(withNew, ids, speaker);
  return "error" in r ? r : { doc: r.doc, speaker };
}

/**
 * Split a line at character offset `at` of its text. Both halves keep the
 * speaker; the second can then be reassigned. The time split is proportional to
 * the text position, so it is an estimate.
 */
export function splitLine(doc: TranscriptDoc, id: string, at: number): Edited {
  const i = indexOf(doc, id);
  if (i < 0) return { error: "Line not found." };
  const seg = doc.segments[i];
  if (!Number.isInteger(at) || at < 1 || at >= seg.text.length) {
    return { error: "Put the cursor inside the line to split it." };
  }
  const a = seg.text.slice(0, at).trim();
  const b = seg.text.slice(at).trim();
  if (!a || !b) return { error: "Both parts of a split need some text." };
  const span = Math.max(0, seg.end - seg.start);
  const mid = Math.min(seg.end, Math.max(seg.start, seg.start + (span * at) / seg.text.length));
  const first: TranscriptSegment = { ...seg, text: a, end: mid, edited: true };
  const second: TranscriptSegment = { ...seg, id: newId(doc.segments), text: b, start: mid, edited: true };
  const segments = doc.segments.slice();
  segments.splice(i, 1, first, second);
  return { doc: { ...doc, segments } };
}

/** Join a line onto the one before it (the previous line's speaker wins). */
export function mergeWithPrevious(doc: TranscriptDoc, id: string): Edited {
  const i = indexOf(doc, id);
  if (i < 0) return { error: "Line not found." };
  if (i === 0) return { error: "This is the first line; there is nothing before it to merge with." };
  const prev = doc.segments[i - 1];
  const cur = doc.segments[i];
  const merged: TranscriptSegment = {
    ...prev,
    text: `${prev.text} ${cur.text}`.replace(/\s+/g, " ").trim(),
    end: Math.max(prev.end, cur.end),
    edited: true,
    speakerLocked: prev.speakerLocked || cur.speakerLocked || undefined,
    reviewed: prev.reviewed && cur.reviewed ? true : undefined,
    speakerMargin:
      prev.speakerMargin === undefined || cur.speakerMargin === undefined
        ? (prev.speakerMargin ?? cur.speakerMargin)
        : Math.min(prev.speakerMargin, cur.speakerMargin),
  };
  const segments = doc.segments.slice();
  segments.splice(i - 1, 2, merged);
  return { doc: { ...doc, segments } };
}

export interface ReplaceOptions {
  find: string;
  replace: string;
  matchCase?: boolean;
  wholeWord?: boolean;
}

export interface ReplacePreview {
  matches: number;
  /** Up to 8 affected lines, for the preview list. */
  lines: { id: string; text: string }[];
}

function buildRegex(o: ReplaceOptions): RegExp {
  const esc = o.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = o.wholeWord ? `(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])` : esc;
  return new RegExp(body, o.matchCase ? "gu" : "giu");
}

/** Count (and optionally apply) a find & replace across every line. */
export function replaceInTranscript(
  doc: TranscriptDoc,
  o: ReplaceOptions,
  apply: boolean,
): { doc: TranscriptDoc; preview: ReplacePreview } | { error: string } {
  if (!o.find) return { error: "Type something to find." };
  if (o.find.length > 200 || o.replace.length > 2000) return { error: "That text is too long." };
  const re = buildRegex(o);
  let matches = 0;
  const lines: ReplacePreview["lines"] = [];
  const segments = doc.segments.map((s) => {
    const hits = s.text.match(re)?.length ?? 0;
    if (!hits) return s;
    matches += hits;
    if (lines.length < 8) lines.push({ id: s.id ?? "", text: s.text });
    if (!apply) return s;
    return { ...s, text: s.text.replace(re, () => o.replace), edited: true };
  });
  if (apply && segments.some((s) => !s.text.trim())) {
    return { error: "That would leave a line empty. Use a replacement that keeps some text." };
  }
  return { doc: apply ? { ...doc, segments } : doc, preview: { matches, lines } };
}
