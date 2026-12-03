import { promises as fs } from "fs";
import path from "path";
import { DATA_DIR } from "@/lib/paths";
import type { TranscriptDoc } from "./types";

/**
 * Undo history for a transcript: a stack of snapshots (the state BEFORE each
 * reviewer edit or re-label), newest last, capped. One shared stack covers text
 * edits, speaker assignments and re-labeling, so "Undo" always reverses the most
 * recent change of any kind. Persisted to data/transcript-history/<id>.json.
 */

const DIR = path.join(DATA_DIR, "transcript-history");
const MAX = 30;

interface Snapshot {
  at: string;
  label: string;
  segments: TranscriptDoc["segments"];
  speakers?: TranscriptDoc["speakers"];
  labelMethod?: TranscriptDoc["labelMethod"];
  labeledAt?: string;
}

export interface UndoInfo {
  label: string;
  count: number;
}

const file = (id: string) => path.join(DIR, `${id}.json`);

async function read(id: string): Promise<Snapshot[]> {
  try {
    const v = JSON.parse(await fs.readFile(file(id), "utf8"));
    return Array.isArray(v) ? (v as Snapshot[]) : [];
  } catch {
    return [];
  }
}

async function write(id: string, stack: Snapshot[]): Promise<void> {
  await fs.mkdir(DIR, { recursive: true });
  await fs.writeFile(file(id), JSON.stringify(stack), "utf8");
}

/** Save the current state so the change about to be made can be undone. */
export async function pushSnapshot(doc: TranscriptDoc, label: string): Promise<void> {
  const stack = await read(doc.sessionId);
  stack.push({
    at: new Date().toISOString(),
    label,
    segments: doc.segments,
    speakers: doc.speakers,
    labelMethod: doc.labelMethod,
    labeledAt: doc.labeledAt,
  });
  await write(doc.sessionId, stack.slice(-MAX));
}

/** Restore the most recent snapshot onto `doc`; null when there is nothing to undo. */
export async function popSnapshot(doc: TranscriptDoc): Promise<{ doc: TranscriptDoc; label: string } | null> {
  const stack = await read(doc.sessionId);
  const snap = stack.pop();
  if (!snap) return null;
  await write(doc.sessionId, stack);
  const { segments, speakers, labelMethod, labeledAt } = snap;
  return { doc: { ...doc, segments, speakers, labelMethod, labeledAt }, label: snap.label };
}

export async function undoInfo(id: string): Promise<UndoInfo | null> {
  const stack = await read(id);
  const top = stack[stack.length - 1];
  return top ? { label: top.label, count: stack.length } : null;
}

export async function removeHistory(id: string): Promise<void> {
  await fs.rm(file(id), { force: true });
}
