import { NextRequest, NextResponse } from "next/server";
import { pushSnapshot, undoInfo } from "@/lib/transcribe/history";
import { readTranscript, saveTranscript } from "@/lib/transcribe/sessions";
import {
  addSpeaker,
  ensureSpeakers,
  mergeSpeakers,
  reassignSegments,
  renameSpeaker,
} from "@/lib/transcribe/speakers";
import type { SpeakerRole, TranscriptDoc } from "@/lib/transcribe/types";

export const runtime = "nodejs";

const ROLES: SpeakerRole[] = ["researcher", "participant", "other"];

/**
 * Reviewer corrections to the speaker labels. One edit per request:
 *  { op: "rename",   id, name?, role? }   — set a display name and/or role (role: null clears it)
 *  { op: "merge",    from, to }            — fold one speaker into another (diarizer split a person)
 *  { op: "reassign", indices, to }         — move segments (a whole turn) to another speaker
 *  { op: "add",      name? }               — create a new speaker (returns its id)
 * Returns { transcript, id? } with the updated transcript.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.op !== "string") {
    return NextResponse.json({ error: "Missing op." }, { status: 400 });
  }
  const transcript = await readTranscript(id);
  if (!transcript) {
    return NextResponse.json({ error: "Transcript not found." }, { status: 404 });
  }

  const known = new Set(ensureSpeakers(transcript).map((s) => s.id));
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  let next: TranscriptDoc;
  let newId: string | undefined;

  switch (body.op) {
    case "rename": {
      const sid = str(body.id);
      if (!sid || !known.has(sid)) {
        return NextResponse.json({ error: "Unknown speaker." }, { status: 400 });
      }
      const name = str(body.name);
      if (name !== undefined && name.length > 80) {
        return NextResponse.json({ error: "Name is too long (80 characters max)." }, { status: 400 });
      }
      let role: SpeakerRole | null | undefined;
      if (body.role === null) role = null;
      else if (body.role !== undefined) {
        if (!ROLES.includes(body.role as SpeakerRole)) {
          return NextResponse.json({ error: "Invalid role." }, { status: 400 });
        }
        role = body.role as SpeakerRole;
      }
      next = renameSpeaker(transcript, sid, { name, role });
      break;
    }
    case "merge": {
      const from = str(body.from);
      const to = str(body.to);
      if (!from || !to || from === to || !known.has(from) || !known.has(to)) {
        return NextResponse.json({ error: "Pick two different existing speakers." }, { status: 400 });
      }
      next = mergeSpeakers(transcript, from, to);
      break;
    }
    case "reassign": {
      const to = str(body.to);
      const indices = body.indices;
      if (
        !Array.isArray(indices) ||
        indices.length === 0 ||
        indices.length > transcript.segments.length ||
        !indices.every(
          (i) => typeof i === "number" && Number.isInteger(i) && i >= 0 && i < transcript.segments.length,
        ) ||
        !to ||
        !known.has(to)
      ) {
        return NextResponse.json({ error: "Invalid segments or speaker." }, { status: 400 });
      }
      next = reassignSegments(transcript, indices as number[], to);
      break;
    }
    case "add": {
      const name = str(body.name);
      if (name !== undefined && name.length > 80) {
        return NextResponse.json({ error: "Name is too long (80 characters max)." }, { status: 400 });
      }
      const r = addSpeaker(transcript, name);
      next = r.doc;
      newId = r.id;
      break;
    }
    default:
      return NextResponse.json({ error: "Unknown op." }, { status: 400 });
  }

  // Snapshot first so the shared Undo (see transcript/route.ts) can reverse this too.
  const label: Record<string, string> = {
    rename: "Edit speaker",
    merge: "Merge speakers",
    reassign: "Change speaker",
    add: "Add speaker",
  };
  await pushSnapshot(transcript, label[body.op as string] ?? "Edit speakers");
  await saveTranscript(next);
  return NextResponse.json({ transcript: next, id: newId, undo: await undoInfo(id) });
}
