import { NextRequest, NextResponse } from "next/server";
import {
  assignLines,
  assignLinesToNewSpeaker,
  confirmLines,
  editLine,
  ensureSegmentIds,
  mergeWithPrevious,
  replaceInTranscript,
  splitLine,
} from "@/lib/transcribe/edit";
import { popSnapshot, pushSnapshot, undoInfo } from "@/lib/transcribe/history";
import { readTranscript, saveTranscript } from "@/lib/transcribe/sessions";
import type { TranscriptDoc } from "@/lib/transcribe/types";

export const runtime = "nodejs";

/**
 * Reviewer edits to the transcript's lines. One edit per request:
 *  { op: "edit",    id, text }                         — change a line's text
 *  { op: "assign",  ids, to | newSpeaker: true, name? } — give lines to a speaker (existing, or a new one)
 *  { op: "confirm", ids }                              — mark lines' speakers as checked (dismisses the review flag)
 *  { op: "split",   id, at, text? }                    — split a line at a character offset (text = unsaved edit, applied first)
 *  { op: "merge",   id, text? }                        — join a line onto the one before it
 *  { op: "replace", find, replace, matchCase?, wholeWord?, dryRun? } — find & replace everywhere
 *  { op: "undo" }                                      — reverse the most recent change
 * Every change except a dry run is snapshotted first, so it can be undone.
 * Returns { transcript, undo } (undo = what the next Undo would reverse, or null),
 * plus { matches, lines } for a replace and { speaker } for a new speaker.
 */
/** What the next Undo would reverse (for the page's Undo button), without loading the transcript. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return NextResponse.json({ undo: await undoInfo(id) });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.op !== "string") {
    return NextResponse.json({ error: "Missing op." }, { status: 400 });
  }
  const stored = await readTranscript(id);
  if (!stored) return NextResponse.json({ error: "Transcript not found." }, { status: 404 });
  const doc = ensureSegmentIds(stored);

  const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const ids = (v: unknown): string[] | null =>
    Array.isArray(v) && v.length > 0 && v.length <= doc.segments.length && v.every((x) => typeof x === "string")
      ? (v as string[])
      : null;

  let next: TranscriptDoc;
  let label: string;
  const extra: Record<string, unknown> = {};

  switch (body.op) {
    case "undo": {
      const r = await popSnapshot(doc);
      if (!r) return fail("Nothing to undo.", 409);
      await saveTranscript(ensureSegmentIds(r.doc));
      return NextResponse.json({
        transcript: ensureSegmentIds(r.doc),
        undo: await undoInfo(id),
        undone: r.label,
      });
    }
    case "edit": {
      const lineId = str(body.id);
      const text = str(body.text);
      if (!lineId || text === undefined) return fail("Missing line or text.");
      const r = editLine(doc, lineId, text);
      if ("error" in r) return fail(r.error);
      next = r.doc;
      label = "Edit line";
      break;
    }
    case "assign": {
      const lineIds = ids(body.ids);
      if (!lineIds) return fail("Pick at least one line.");
      if (body.newSpeaker === true) {
        const name = str(body.name);
        if (name !== undefined && name.length > 80) return fail("Name is too long (80 characters max).");
        const r = assignLinesToNewSpeaker(doc, lineIds, name);
        if ("error" in r) return fail(r.error);
        next = r.doc;
        extra.speaker = r.speaker;
      } else {
        const to = str(body.to);
        if (!to) return fail("Pick a speaker.");
        const r = assignLines(doc, lineIds, to);
        if ("error" in r) return fail(r.error);
        next = r.doc;
      }
      label = lineIds.length === 1 ? "Change speaker" : `Change speaker (${lineIds.length} lines)`;
      break;
    }
    case "confirm": {
      const lineIds = ids(body.ids);
      if (!lineIds) return fail("Pick at least one line.");
      const r = confirmLines(doc, lineIds);
      if ("error" in r) return fail(r.error);
      next = r.doc;
      label = lineIds.length === 1 ? "Mark line as checked" : `Mark ${lineIds.length} lines as checked`;
      break;
    }
    case "split": {
      const lineId = str(body.id);
      if (!lineId || typeof body.at !== "number") return fail("Missing line or split position.");
      // `text` = the line's unsaved edit; apply it first so the offset matches.
      const base = body.text === undefined ? { doc } : editLine(doc, lineId, str(body.text) ?? "");
      if ("error" in base) return fail(base.error);
      const r = splitLine(base.doc, lineId, body.at);
      if ("error" in r) return fail(r.error);
      next = r.doc;
      label = "Split line";
      break;
    }
    case "merge": {
      const lineId = str(body.id);
      if (!lineId) return fail("Missing line.");
      const base = body.text === undefined ? { doc } : editLine(doc, lineId, str(body.text) ?? "");
      if ("error" in base) return fail(base.error);
      const r = mergeWithPrevious(base.doc, lineId);
      if ("error" in r) return fail(r.error);
      next = r.doc;
      label = "Merge lines";
      break;
    }
    case "replace": {
      const find = str(body.find);
      const replace = str(body.replace);
      if (find === undefined || replace === undefined) return fail("Missing find or replace text.");
      const r = replaceInTranscript(
        doc,
        { find, replace, matchCase: body.matchCase === true, wholeWord: body.wholeWord === true },
        body.dryRun !== true,
      );
      if ("error" in r) return fail(r.error);
      extra.matches = r.preview.matches;
      extra.lines = r.preview.lines;
      if (body.dryRun === true || r.preview.matches === 0) {
        return NextResponse.json({ transcript: doc, undo: await undoInfo(id), ...extra });
      }
      next = r.doc;
      label = `Replace “${find.length > 24 ? find.slice(0, 24) + "…" : find}”`;
      break;
    }
    default:
      return fail("Unknown op.");
  }

  await pushSnapshot(doc, label);
  await saveTranscript(next);
  return NextResponse.json({ transcript: next, undo: await undoInfo(id), ...extra });
}
