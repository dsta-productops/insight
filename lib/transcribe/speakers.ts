import type { Speaker, SpeakerInfo, SpeakerRole, TranscriptDoc, TranscriptSegment } from "./types";

/**
 * Pure helpers for the speaker table. No filesystem or server imports, so the
 * review page (client) and the API routes share the exact same logic.
 */

type WithSpeakers = Pick<TranscriptDoc, "speakers">;

const LEGACY_NAME: Record<string, string> = {
  researcher: "Researcher",
  participant: "Participant",
};
const LEGACY_ROLE: Record<string, SpeakerRole> = {
  researcher: "researcher",
  participant: "participant",
};

/** "spk_3" -> 4 (1-based, for "Speaker 4"); undefined for non-numeric IDs. */
function ordinal(id: Speaker): number | undefined {
  const m = /^spk_(\d+)$/.exec(id);
  return m ? Number(m[1]) + 1 : undefined;
}

/** Display name for a speaker ID: the reviewer's name, else a sensible default. */
export function speakerName(doc: WithSpeakers | undefined, id: Speaker): string {
  const named = doc?.speakers?.find((s) => s.id === id)?.name?.trim();
  if (named) return named;
  if (LEGACY_NAME[id]) return LEGACY_NAME[id];
  const n = ordinal(id);
  return n ? `Speaker ${n}` : id;
}

export function speakerRole(doc: WithSpeakers | undefined, id: Speaker): SpeakerRole | undefined {
  return doc?.speakers?.find((s) => s.id === id)?.role ?? LEGACY_ROLE[id];
}

/** Speaker IDs in order of first appearance in the transcript. */
export function speakersInUse(segments: TranscriptSegment[]): Speaker[] {
  const seen: Speaker[] = [];
  for (const s of segments) if (s.speaker && !seen.includes(s.speaker)) seen.push(s.speaker);
  return seen;
}

/**
 * The speaker table for a transcript, always covering every ID that appears in
 * the segments (older transcripts have no table at all). Order = first
 * appearance; names/roles already set are preserved.
 */
export function ensureSpeakers(doc: TranscriptDoc): SpeakerInfo[] {
  const existing = doc.speakers ?? [];
  const out: SpeakerInfo[] = [];
  for (const id of speakersInUse(doc.segments)) {
    out.push(existing.find((s) => s.id === id) ?? { id, role: LEGACY_ROLE[id] });
  }
  // Keep manually-added speakers that no segment uses yet.
  for (const s of existing) if (!out.some((o) => o.id === s.id)) out.push(s);
  return out;
}

/** A new, unused "spk_N" ID. */
export function nextSpeakerId(doc: TranscriptDoc): Speaker {
  const used = new Set([...(doc.speakers ?? []).map((s) => s.id), ...speakersInUse(doc.segments)]);
  for (let i = 0; ; i++) if (!used.has(`spk_${i}`)) return `spk_${i}`;
}

/** "Speaker: text" prefix for LLM prompts (recap/summary); empty when unlabeled. */
export function promptSpeakerPrefix(doc: WithSpeakers | undefined, id: Speaker | undefined): string {
  return id ? `${speakerName(doc, id)}: ` : "";
}

/**
 * Heuristic starting roles: interviewers ask the questions. The speaker with the
 * clearly highest share of question-like turns is the researcher; everyone else
 * is a participant. Deterministic and offline — the reviewer corrects it.
 * Leaves roles unset when the signal is weak (e.g. a panel with no obvious host).
 */
export function proposeRoles(segments: TranscriptSegment[], speakers: SpeakerInfo[]): SpeakerInfo[] {
  if (speakers.length === 0) return speakers;
  const stats = speakers.map((sp) => {
    const own = segments.filter((s) => s.speaker === sp.id);
    const q = own.filter((s) => s.text.includes("?")).length;
    return { id: sp.id, rate: own.length ? q / own.length : 0, n: own.length };
  });
  const ranked = [...stats].sort((a, b) => b.rate - a.rate);
  const top = ranked[0];
  const second = ranked[1];
  const clear =
    top.n >= 3 && top.rate >= 0.25 && (!second || top.rate >= second.rate * 1.5);
  return speakers.map((sp) => ({
    ...sp,
    role: sp.role ?? (clear ? (sp.id === top.id ? "researcher" : "participant") : undefined),
  }));
}

/* ---------------- edits (return a new TranscriptDoc) ---------------- */

export function renameSpeaker(
  doc: TranscriptDoc,
  id: Speaker,
  patch: { name?: string; role?: SpeakerRole | null },
): TranscriptDoc {
  const speakers = ensureSpeakers(doc).map((s) => {
    if (s.id !== id) return s;
    const next = { ...s };
    if (patch.name !== undefined) {
      const n = patch.name.trim();
      if (n) next.name = n;
      else delete next.name;
    }
    if (patch.role !== undefined) {
      if (patch.role) next.role = patch.role;
      else delete next.role;
    }
    return next;
  });
  return { ...doc, speakers };
}

/** Fold `from` into `to` — for when the diarizer split one person into two. */
export function mergeSpeakers(doc: TranscriptDoc, from: Speaker, to: Speaker): TranscriptDoc {
  if (from === to) return doc;
  const segments = doc.segments.map((s) => (s.speaker === from ? { ...s, speaker: to } : s));
  const speakers = ensureSpeakers({ ...doc, segments }).filter((s) => s.id !== from);
  return { ...doc, segments, speakers };
}

/**
 * Move segments (a whole turn, typically) to another speaker, creating the table
 * entry if needed. A speaker left with no segments stays in the table until
 * merged away.
 */
export function reassignSegments(doc: TranscriptDoc, indices: number[], to: Speaker): TranscriptDoc {
  const set = new Set(indices.filter((i) => i >= 0 && i < doc.segments.length));
  if (set.size === 0) return doc;
  const segments = doc.segments.map((s, i) => (set.has(i) ? { ...s, speaker: to } : s));
  const table = ensureSpeakers(doc);
  const speakers = table.some((s) => s.id === to) ? table : [...table, { id: to }];
  return { ...doc, segments, speakers };
}

/** Add an unused speaker so segments can be reassigned to someone new. */
export function addSpeaker(doc: TranscriptDoc, name?: string): { doc: TranscriptDoc; id: Speaker } {
  const id = nextSpeakerId(doc);
  const info: SpeakerInfo = name?.trim() ? { id, name: name.trim() } : { id };
  return { doc: { ...doc, speakers: [...ensureSpeakers(doc), info] }, id };
}
