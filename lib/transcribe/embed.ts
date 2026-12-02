import { spawn } from "child_process";
import os from "os";

/**
 * Voice embeddings ("fingerprints") for short audio chunks, via the
 * `sherpa-onnx-node` native addon.
 *
 * Runs in a CHILD PROCESS rather than in the Next.js server, for two reasons:
 * the work is synchronous and CPU-heavy (≈55 ms per chunk) and would freeze the
 * server for the whole labeling pass; and a native crash then kills only the
 * child, so the caller can fall back to the plain diarizer. The child is a tiny
 * inline script run with the server's own Node binary, so no extra file has to
 * be shipped in the desktop bundle.
 */

const WORKER = `
const path = require("path");
const { createRequire } = require("module");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const job = JSON.parse(input);
    const sherpa = createRequire(path.join(job.root, "noop.js"))("sherpa-onnx-node");
    const ex = new sherpa.SpeakerEmbeddingExtractor({
      model: job.model, numThreads: job.threads, debug: false, provider: "cpu",
    });
    const wave = sherpa.readWave(job.wav);
    const out = [];
    let last = -1;
    job.chunks.forEach(([s, e], i) => {
      const a = Math.max(0, Math.floor(s * wave.sampleRate));
      const b = Math.min(wave.samples.length, Math.ceil(e * wave.sampleRate));
      const st = ex.createStream();
      st.acceptWaveform({ sampleRate: wave.sampleRate, samples: wave.samples.slice(a, b) });
      const v = ex.compute(st);
      let n = 0;
      for (let t = 0; t < v.length; t++) n += v[t] * v[t];
      n = Math.sqrt(n) || 1;
      const u = new Float32Array(v.length);
      for (let t = 0; t < v.length; t++) u[t] = v[t] / n;
      out.push(Buffer.from(u.buffer).toString("base64"));
      const pct = Math.floor(((i + 1) / job.chunks.length) * 100);
      if (pct > last) { last = pct; process.stderr.write("P " + pct + "\\n"); }
    });
    process.stdout.write(JSON.stringify(out));
  } catch (e) {
    process.stderr.write("E " + (e && e.message ? e.message : String(e)) + "\\n");
    process.exit(1);
  }
});
`;

export class EmbedUnavailableError extends Error {}

/**
 * Embed [start, end) second ranges of a 16 kHz mono WAV. Returns one unit
 * vector per chunk. Throws EmbedUnavailableError if the native addon can't run.
 */
export async function embedChunks(
  wavPath: string,
  modelPath: string,
  chunks: [number, number][],
  onProgress?: (pct: number) => void,
): Promise<Float32Array[]> {
  const root = process.env.SHERPA_NODE_ROOT ?? process.cwd();
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", WORKER], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString("utf8");
      for (const line of s.split("\n")) {
        const m = /^P (\d+)$/.exec(line.trim());
        if (m) onProgress?.(Number(m[1]));
        else if (line.trim()) err += line.trim().replace(/^E /, "") + "\n";
      }
    });
    child.on("error", (e) => reject(new EmbedUnavailableError(`Could not start the embedding step: ${e.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new EmbedUnavailableError(`Embedding step failed${err ? `: ${err.trim()}` : ` (exit ${code})`}.`));
        return;
      }
      try {
        const rows = JSON.parse(out) as string[];
        const vecs = rows.map((b64) => {
          const buf = Buffer.from(b64, "base64");
          return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
        });
        if (vecs.length !== chunks.length) throw new Error("count mismatch");
        resolve(vecs);
      } catch (e) {
        reject(new EmbedUnavailableError(`Embedding output was unreadable: ${(e as Error).message}`));
      }
    });
    child.stdin.end(JSON.stringify({ root, model: modelPath, wav: wavPath, chunks, threads }));
  });
}
