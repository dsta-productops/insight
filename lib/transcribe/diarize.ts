import { spawn } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { ASSETS_DIR } from "@/lib/paths";
import { clusterMargins, estimateSpeakerCount, spectralCluster } from "./cluster";
import { embedChunks, EmbedUnavailableError } from "./embed";
import { toWhisperWav, transcribe } from "./providers";
import { buildWhisperPrompt } from "./prompt";
import { stripLineState } from "./edit";
import { proposeRoles } from "./speakers";
import type { SpeakerInfo, TranscriptSegment } from "./types";

/**
 * Voice-based speaker diarization (who spoke when) via the sherpa-onnx
 * `offline-speaker-diarization` command-line tool — a self-contained native
 * binary run the same way as `whisper-cli`, fully offline, CPU only.
 *
 * Pipeline: audio -> 16 kHz mono WAV -> diarizer -> speaker turns ->
 * `assignSpeakers` merges the turns into the Whisper segments (splitting a
 * segment where the speaker changes mid-way).
 *
 * Tuned on stitched real-speaker test clips (see AI_HANDOFF.md): the
 * 3D-Speaker ERes2Net English embedding model with cluster-threshold 0.9
 * recovered the true speaker count on 9 of 10 clips with 2–5 speakers. The
 * count is still an ESTIMATE — callers should let the user override it.
 */

const EXE =
  process.platform === "win32"
    ? "sherpa-onnx-offline-speaker-diarization.exe"
    : "sherpa-onnx-offline-speaker-diarization";
const DIARIZE_DIR = path.join(ASSETS_DIR, "models", "diarize");

/** Cluster-distance threshold used when the user doesn't give a speaker count. */
export const DEFAULT_THRESHOLD = 0.9;

export class DiarizeUnavailableError extends Error {}

export interface Turn {
  start: number;
  end: number;
  /** Raw cluster number from the diarizer. */
  speaker: number;
  /** Chunked method only: how clearly this stretch matched its speaker (see clusterMargins). */
  margin?: number;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function segmentationModelPath(): string {
  return process.env.DIARIZE_SEG_MODEL ?? path.join(DIARIZE_DIR, "segmentation.onnx");
}
function embeddingModelPath(): string {
  return process.env.DIARIZE_EMB_MODEL ?? path.join(DIARIZE_DIR, "embedding.onnx");
}

async function resolveBin(): Promise<string> {
  if (process.env.DIARIZE_BIN) return process.env.DIARIZE_BIN;
  const bundled = path.join(DIARIZE_DIR, "bin", EXE);
  if (await exists(bundled)) return bundled;
  return EXE; // fall back to PATH
}

/** Whether voice diarization can run here, and if not, why (for the UI/fallback). */
export async function diarizeStatus(): Promise<{ available: boolean; reason?: string }> {
  for (const [what, p] of [
    ["segmentation model", segmentationModelPath()],
    ["speaker-embedding model", embeddingModelPath()],
  ] as const) {
    if (!(await exists(p))) {
      return {
        available: false,
        reason: `Voice model not installed (${what} missing at ${p}). Run scripts/setup-diarize.sh.`,
      };
    }
  }
  return { available: true };
}

const TURN_RE = /^\s*(\d+(?:\.\d+)?)\s*--\s*(\d+(?:\.\d+)?)\s+speaker_(\d+)\s*$/;
const PROGRESS_RE = /progress\s+(\d+(?:\.\d+)?)%/g;

/** Run the diarizer over an audio file and return its speaker turns. */
export async function diarizeAudio(
  audioPath: string,
  opts: { numSpeakers?: number; threshold?: number; onProgress?: (pct: number) => void } = {},
): Promise<Turn[]> {
  const status = await diarizeStatus();
  if (!status.available) throw new DiarizeUnavailableError(status.reason);

  const bin = await resolveBin();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "insight-diarize-"));
  const wav = path.join(tmpDir, "audio.wav");
  try {
    await toWhisperWav(audioPath, wav);

    const threads = String(Math.max(1, Math.min(4, os.cpus().length)));
    const args = [
      `--segmentation.pyannote-model=${segmentationModelPath()}`,
      `--embedding.model=${embeddingModelPath()}`,
      `--segmentation.num-threads=${threads}`,
      `--embedding.num-threads=${threads}`,
      "--min-duration-on=0.3",
      "--min-duration-off=0.5",
      "--print-args=false",
    ];
    if (opts.numSpeakers && opts.numSpeakers > 0) {
      args.push(`--clustering.num-clusters=${Math.round(opts.numSpeakers)}`);
    } else {
      args.push(`--clustering.cluster-threshold=${opts.threshold ?? DEFAULT_THRESHOLD}`);
    }
    args.push(wav);

    const stdout = await new Promise<string>(
      (resolve, reject) => {
        const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let errBuf = "";
        let lastPct = -1;
        child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => {
          errBuf += d.toString("utf8");
          let m: RegExpExecArray | null;
          let pct = lastPct;
          PROGRESS_RE.lastIndex = 0;
          while ((m = PROGRESS_RE.exec(errBuf))) pct = Math.floor(Number(m[1]));
          if (pct > lastPct) {
            lastPct = pct;
            opts.onProgress?.(pct);
          }
          if (errBuf.length > 8192) errBuf = errBuf.slice(-4096); // bound memory
        });
        child.on("error", (e) => {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            reject(
              new DiarizeUnavailableError(
                `${EXE} not found. Run scripts/setup-diarize.sh or set DIARIZE_BIN.`,
              ),
            );
          } else reject(e);
        });
        child.on("close", (code) => {
          if (code === 0) resolve(out);
          else reject(new Error(`Diarizer exited with code ${code}: ${errBuf.slice(-400).trim()}`));
        });
      },
    );

    const turns: Turn[] = [];
    for (const line of stdout.split("\n")) {
      const m = TURN_RE.exec(line);
      if (m) turns.push({ start: Number(m[1]), end: Number(m[2]), speaker: Number(m[3]) });
    }
    turns.sort((a, b) => a.start - b.start);
    return turns;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/* ---------------- merging speaker turns into transcript segments ---------------- */

interface Run {
  start: number;
  end: number;
  speaker: number;
}

function overlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/** Gap between two intervals (0 if they overlap). */
function gap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.max(a0, b0) - Math.min(a1, b1));
}

/** The speaker who talks the most within [a, b], or null if nobody does. */
function dominantSpeaker(turns: Turn[], a: number, b: number): number | null {
  const by = new Map<number, number>();
  for (const t of turns) {
    const o = overlap(a, b, t.start, t.end);
    if (o > 0) by.set(t.speaker, (by.get(t.speaker) ?? 0) + o);
  }
  let best: number | null = null;
  let bestO = 0;
  for (const [sp, o] of by) {
    if (o > bestO) {
      best = sp;
      bestO = o;
    }
  }
  return best;
}

/** Nearest turn's speaker within `maxGap` seconds, for segments that fall in a diarizer gap. */
function nearestSpeaker(turns: Turn[], a: number, b: number, maxGap = 1.5): number | null {
  let best: number | null = null;
  let bestGap = maxGap;
  for (const t of turns) {
    const g = gap(a, b, t.start, t.end);
    if (g <= bestGap) {
      best = t.speaker;
      bestGap = g;
    }
  }
  return best;
}

/**
 * Split one segment into runs of a single speaker. A speaker change shorter than
 * 1 s is treated as a diarizer blip and absorbed, so a stray "mm-hm" doesn't
 * shred a long answer. The limit is absolute, NOT relative to the segment: a
 * relative limit swallowed every real turn inside long Whisper segments.
 */
function speakerRuns(seg: TranscriptSegment, turns: Turn[]): Run[] {
  const { start: s, end: e } = seg;
  if (e - s <= 0.05) {
    const sp = dominantSpeaker(turns, s, s + 0.05) ?? nearestSpeaker(turns, s, e);
    return sp == null ? [] : [{ start: s, end: e, speaker: sp }];
  }
  const cuts = new Set<number>([s, e]);
  for (const t of turns) {
    if (t.start > s && t.start < e) cuts.add(t.start);
    if (t.end > s && t.end < e) cuts.add(t.end);
  }
  const bounds = [...cuts].sort((x, y) => x - y);

  let runs: { start: number; end: number; speaker: number | null }[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i];
    const b = bounds[i + 1];
    if (b - a < 0.01) continue;
    runs.push({ start: a, end: b, speaker: dominantSpeaker(turns, a, b) });
  }
  if (runs.length === 0) return [];

  // Fill silent gaps from the previous speaker (or the next, for leading gaps).
  let prev: number | null = null;
  for (const r of runs) {
    if (r.speaker == null) r.speaker = prev;
    else prev = r.speaker;
  }
  let next: number | null = null;
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].speaker == null) runs[i].speaker = next;
    else next = runs[i].speaker;
  }
  if (runs.every((r) => r.speaker == null)) {
    const sp = nearestSpeaker(turns, s, e);
    return sp == null ? [] : [{ start: s, end: e, speaker: sp }];
  }

  const merge = (rs: Run[]): Run[] => {
    const out: Run[] = [];
    for (const r of rs) {
      const last = out[out.length - 1];
      if (last && last.speaker === r.speaker) last.end = r.end;
      else out.push({ ...r });
    }
    return out;
  };

  let cur = merge(runs as Run[]);
  const minLen = 1.0;
  while (cur.length > 1) {
    let k = 0;
    for (let i = 1; i < cur.length; i++) {
      if (cur[i].end - cur[i].start < cur[k].end - cur[k].start) k = i;
    }
    if (cur[k].end - cur[k].start >= minLen) break;
    // Absorb the shortest run into its longer neighbour.
    const left = cur[k - 1];
    const right = cur[k + 1];
    const into =
      left && right
        ? left.end - left.start >= right.end - right.start
          ? left
          : right
        : (left ?? right)!;
    cur[k] = { ...cur[k], speaker: into.speaker };
    cur = merge(cur);
  }
  cur[0].start = s;
  cur[cur.length - 1].end = e;
  return cur;
}

/** Split `text` into `weights.length` pieces at word boundaries, proportional to the weights. */
function splitText(text: string, weights: number[]): string[] | null {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < weights.length) return null;
  const total = weights.reduce((a, b) => a + b, 0);
  const ends: number[] = []; // cumulative char offset at the end of each word
  let c = 0;
  for (const w of words) {
    c += w.length + 1;
    ends.push(c);
  }
  const chars = ends[ends.length - 1];
  const cuts: number[] = []; // exclusive word index where each piece (except the last) ends
  let acc = 0;
  let from = 0;
  for (let i = 0; i < weights.length - 1; i++) {
    acc += weights[i];
    const target = (acc / total) * chars;
    let best = from;
    let bestD = Infinity;
    // Leave at least one word for every remaining piece. Speakers change at
    // sentence boundaries far more often than inside them, and the time-based
    // target is only approximate, so sentence ends are strongly preferred.
    for (let j = from; j < words.length - (weights.length - 1 - i); j++) {
      const sentenceEnd = /[.?!]["')\]]*$/.test(words[j]);
      const off = Math.abs(ends[j] - target);
      // A sentence end within 15 % of the text length of the target beats any mid-sentence cut.
      const d = sentenceEnd ? Math.max(0, off - 0.15 * chars) - 0.001 : off;
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    }
    cuts.push(best + 1);
    from = best + 1;
  }
  const pieces: string[] = [];
  let a = 0;
  for (const cut of [...cuts, words.length]) {
    pieces.push(words.slice(a, cut).join(" "));
    a = cut;
  }
  return pieces.every(Boolean) ? pieces : null;
}

/**
 * Undo a previous labeling pass: strip speakers and merge back any segments that
 * were split at a speaker change, restoring the transcript as Whisper wrote it.
 * Makes re-labeling idempotent.
 */
export function unsplitSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  let lastSplitId: string | undefined;
  for (const seg of segments) {
    const prev = out[out.length - 1];
    if (seg.splitId && seg.splitId === lastSplitId && prev) {
      prev.end = Math.max(prev.end, seg.end);
      prev.text = `${prev.text} ${seg.text}`.trim();
    } else {
      const copy = { ...seg };
      delete copy.speaker;
      delete copy.splitId;
      out.push(copy);
    }
    lastSplitId = seg.splitId;
  }
  return out;
}

/**
 * Give every transcript segment a speaker ID ("spk_0", "spk_1", … numbered by
 * first appearance), splitting a segment where the voice changes inside it.
 * Whisper gives no word timestamps here, so a split's text boundary is placed
 * proportionally to the time (snapped to a sentence end when one is close) —
 * approximate, but it always lands on a word boundary.
 */
export async function assignSpeakers(
  segments: TranscriptSegment[],
  turns: Turn[],
  retext?: (start: number, end: number) => Promise<string>,
): Promise<{ segments: TranscriptSegment[]; speakers: SpeakerInfo[] }> {
  /**
   * Review margin for a piece: the weakest chunk overlapping it. A chunk that
   * disagrees with the piece's speaker (a blip absorbed into the neighbour)
   * counts as 0, so it is flagged rather than silently outvoted.
   */
  const hasMargins = turns.some((t) => t.margin !== undefined);
  const marginFor = (start: number, end: number, speaker: number): number | undefined => {
    if (!hasMargins) return undefined;
    let m: number | undefined;
    for (const t of turns) {
      if (t.margin === undefined || Math.min(end, t.end) - Math.max(start, t.start) < 0.15) continue;
      const v = t.speaker === speaker ? t.margin : 0;
      m = m === undefined ? v : Math.min(m, v);
    }
    return m;
  };
  const raw: TranscriptSegment[] = [];
  let lastRaw: number | undefined;
  let segNo = 0;
  const rawSpeaker = new Map<TranscriptSegment, number>();

  for (const seg of segments) {
    segNo++;
    const runs = speakerRuns(seg, turns);
    if (runs.length === 0) {
      // Not covered by any turn: keep the previous speaker rather than leave a hole.
      const piece = { ...seg };
      if (lastRaw != null) rawSpeaker.set(piece, lastRaw);
      raw.push(piece);
      continue;
    }
    // Where the voice changes inside a segment, re-transcribe each run's audio on
    // its own: Whisper's word times drift and a proportional text split misplaces
    // words, but text from the run's own audio is tied to the right voice.
    let texts: string[] | null = null;
    if (runs.length > 1 && retext) {
      const per = await Promise.all(runs.map((r) => retext(r.start, r.end)));
      const keep = per.map((t) => t.length > 0);
      // A run with no speech (blip, silence) is dropped; its time goes to the previous run.
      if (keep.filter(Boolean).length > 1) {
        const merged: typeof runs = [];
        const mt: string[] = [];
        runs.forEach((r, i) => {
          if (keep[i]) {
            merged.push({ ...r });
            mt.push(per[i]);
          } else if (merged.length) merged[merged.length - 1].end = r.end;
          else if (i + 1 < runs.length) runs[i + 1] = { ...runs[i + 1], start: r.start };
        });
        runs.splice(0, runs.length, ...merged);
        texts = mt;
      }
    }
    if (runs.length > 1 && !texts) {
      texts = splitText(
        seg.text,
        runs.map((r) => r.end - r.start),
      );
    }
    if (runs.length > 1 && texts) {
      runs.forEach((r, i) => {
        const piece = { ...seg, start: r.start, end: r.end, text: texts[i], splitId: `s${segNo}` };
        const mg = marginFor(r.start, r.end, r.speaker);
        if (mg !== undefined) piece.speakerMargin = mg;
        rawSpeaker.set(piece, r.speaker);
        raw.push(piece);
        lastRaw = r.speaker;
      });
    } else {
      // Single run, or too few words to split: the longest run owns the segment.
      const owner = runs.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
      const piece = { ...seg };
      const mg = marginFor(seg.start, seg.end, owner.speaker);
      if (mg !== undefined) piece.speakerMargin = mg;
      rawSpeaker.set(piece, owner.speaker);
      raw.push(piece);
      lastRaw = owner.speaker;
    }
  }

  const ids = new Map<number, string>();
  const out = raw.map((piece) => {
    const r = rawSpeaker.get(piece);
    if (r == null) return piece;
    if (!ids.has(r)) ids.set(r, `spk_${ids.size}`);
    return { ...piece, speaker: ids.get(r)! };
  });
  const speakers: SpeakerInfo[] = [...ids.values()].map((id) => ({ id }));
  return { segments: out, speakers };
}

/** Chunk length / minimum length for the chunked method (tuned in insight-test-audio/eval). */
const CHUNK_SEC = 1.5;
const CHUNK_MIN_SEC = 0.6;

/**
 * Chunked diarization: take the diarizer's speech boundaries (run over-segmented,
 * so its own clustering barely matters), cut them into ≤ 1.5 s chunks, embed each
 * chunk, and cluster the chunks spectrally. Held-out accuracy ≈ +10 points over
 * the plain diarizer, because a turn holding two voices no longer gets one
 * blurred fingerprint. Throws EmbedUnavailableError when the embedding step
 * can't run — the caller falls back to `diarizeAudio`.
 */
export async function diarizeChunked(
  wavPath: string,
  opts: { numSpeakers?: number; onProgress?: (pct: number) => void } = {},
): Promise<Turn[]> {
  // 0–50 %: speech boundaries. 50–100 %: voice fingerprints.
  const bounds = await diarizeAudio(wavPath, {
    threshold: 0.1,
    onProgress: (p) => opts.onProgress?.(Math.floor(p / 2)),
  });
  const chunks: [number, number][] = [];
  for (const t of bounds) {
    const n = Math.max(1, Math.round((t.end - t.start) / CHUNK_SEC));
    const step = (t.end - t.start) / n;
    for (let i = 0; i < n; i++) {
      if (step >= CHUNK_MIN_SEC) chunks.push([t.start + i * step, t.start + (i + 1) * step]);
    }
  }
  if (chunks.length < 4) throw new EmbedUnavailableError("Too little speech for chunked clustering.");

  const V = await embedChunks(wavPath, embeddingModelPath(), chunks, (p) =>
    opts.onProgress?.(50 + Math.floor(p / 2)),
  );
  const k =
    opts.numSpeakers && opts.numSpeakers > 0
      ? Math.round(opts.numSpeakers)
      : estimateSpeakerCount(V);
  const labels = spectralCluster(V, Math.min(k, V.length));

  // One turn per chunk, NOT merged: each keeps its own margin so a single doubtful
  // chunk can be flagged without flagging a whole long turn. speakerRuns merges
  // adjacent same-speaker stretches itself, so the labels are unchanged.
  const margins = clusterMargins(V, labels);
  const turns: Turn[] = chunks.map(([start, end], i) => ({
    start,
    end,
    speaker: labels[i],
    margin: margins[i],
  }));
  return turns;
}

/**
 * Write seconds [start, end) of a 16 kHz mono 16-bit PCM WAV to `out`.
 * Walks the RIFF chunks (afconvert/ffmpeg may add extras before `data`).
 */
async function sliceWav(wav: Buffer, start: number, end: number, out: string): Promise<void> {
  const RATE = 16000;
  let pos = 12;
  let dataAt = -1;
  let dataLen = 0;
  while (pos + 8 <= wav.length) {
    const id = wav.toString("ascii", pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    if (id === "data") {
      dataAt = pos + 8;
      dataLen = Math.min(size, wav.length - dataAt);
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (dataAt < 0) throw new Error("Unsupported WAV layout.");
  const from = Math.max(0, Math.floor(start * RATE)) * 2;
  const to = Math.min(dataLen, Math.ceil(end * RATE) * 2);
  const pcm = wav.subarray(dataAt + from, dataAt + Math.max(from, to));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  await fs.writeFile(out, Buffer.concat([h, pcm]));
}

/** Diarize an audio file and label a transcript's segments with it. */
export async function diarizeTranscript(
  segments: TranscriptSegment[],
  audioPath: string,
  opts: { numSpeakers?: number; threshold?: number; onProgress?: (pct: number) => void; sessionId?: string } = {},
): Promise<{ segments: TranscriptSegment[]; speakers: SpeakerInfo[] }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "insight-label-"));
  try {
    const wavPath = path.join(tmpDir, "audio.wav");
    await toWhisperWav(audioPath, wavPath);
    let turns: Turn[];
    if (process.env.DIARIZE_METHOD === "cli") {
      turns = await diarizeAudio(wavPath, opts);
    } else {
      try {
        turns = await diarizeChunked(wavPath, opts);
      } catch (e) {
        // Embedding add-on missing/crashed, or almost no speech: use the plain diarizer.
        if (!(e instanceof EmbedUnavailableError)) throw e;
        console.warn(`[diarize] chunked method unavailable, using plain diarizer: ${e.message}`);
        turns = await diarizeAudio(wavPath, opts);
      }
    }
    if (turns.length === 0) throw new Error("The diarizer found no speech in the audio.");

    const wav = await fs.readFile(wavPath);
    const prompt = await buildWhisperPrompt(opts.sessionId).catch(() => undefined);
    let n = 0;
    // Serialised: whisper.cpp is CPU-bound, parallel runs just fight for cores.
    let chain: Promise<unknown> = Promise.resolve();
    const retext = (start: number, end: number) => {
      const job = chain.then(async () => {
        const clip = path.join(tmpDir, `clip-${n++}.wav`);
        try {
          // A little padding so edge words aren't clipped.
          await sliceWav(wav, Math.max(0, start - 0.1), end + 0.1, clip);
          const segs = await transcribe(clip, prompt);
          return segs.map((x) => x.text).join(" ").trim();
        } catch {
          return "";
        }
      });
      chain = job.catch(() => undefined);
      return job;
    };

    const assigned = await assignSpeakers(unsplitSegments(segments).map(stripLineState), turns, retext);
    return { ...assigned, speakers: proposeRoles(assigned.segments, assigned.speakers) };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}
