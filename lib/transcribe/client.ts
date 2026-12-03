import type { TranscriptDoc } from "./types";

/** Browser-side helper for PATCH /api/sessions/[id]/transcript (see that route for the ops). */
export interface UndoInfo {
  label: string;
  count: number;
}

export interface TranscriptEditResult {
  transcript: TranscriptDoc;
  /** What the next Undo would reverse; null when there is nothing to undo. */
  undo: UndoInfo | null;
  /** replace: number of matches (and a few affected lines). */
  matches?: number;
  lines?: { id: string; text: string }[];
  /** assign to a new speaker: its ID. */
  speaker?: string;
  /** undo: the label of what was reversed. */
  undone?: string;
}

export async function patchTranscript(
  sessionId: string,
  body: Record<string, unknown>,
): Promise<TranscriptEditResult> {
  const r = await fetch(`/api/sessions/${sessionId}/transcript`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.error ?? `Request failed (${r.status}).`);
  return json as TranscriptEditResult;
}

export async function fetchUndo(sessionId: string): Promise<UndoInfo | null> {
  const r = await fetch(`/api/sessions/${sessionId}/transcript`);
  if (!r.ok) return null;
  const json = await r.json().catch(() => null);
  return json?.undo ?? null;
}
