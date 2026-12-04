import { NextRequest, NextResponse } from "next/server";
import { DiarizeUnavailableError, diarizeTranscript, unsplitSegments } from "@/lib/transcribe/diarize";
import { labelSpeakers } from "@/lib/transcribe/label";
import { clearEditState, stripLineState } from "@/lib/transcribe/edit";
import { pushSnapshot } from "@/lib/transcribe/history";
import { findAudioFile, readTranscript, saveTranscript } from "@/lib/transcribe/sessions";
import { ensureSpeakers } from "@/lib/transcribe/speakers";

export const runtime = "nodejs";
// Vercel-only cap (Hobby plan max is 300). The bundled desktop server ignores
// this export and imposes no timeout, so the local labeling pass is unaffected.
export const maxDuration = 300;

/**
 * Run the post-session speaker-labeling pass over a finished transcript and
 * persist the labels. Idempotent: re-running relabels from scratch (speaker
 * names and hand edits are replaced, since speaker IDs are renumbered and lines
 * rebuilt). The previous state is snapshotted, so the review page's Undo restores it.
 *
 * Body (all optional): { numSpeakers?: number, method?: "auto" | "text" }
 *  - "auto" (default): voice-based diarization of the session audio — any number
 *    of speakers. `numSpeakers` pins the count; omitted, the diarizer estimates it.
 *  - "text": the older text-only pass (exactly two roles, no audio needed). Also
 *    the automatic fallback when the voice models or the audio aren't available;
 *    that case is announced with a {notice} line, never silent.
 *
 * Streams progress as newline-delimited JSON — {progress:<pct>} lines, optionally
 * a {notice:<msg>}, then a final {transcript:<doc>} (or {error:<msg>}) — so the
 * review page can show a live percentage instead of an opaque spinner.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as {
    numSpeakers?: unknown;
    method?: unknown;
  };
  const numSpeakers =
    typeof body.numSpeakers === "number" && Number.isInteger(body.numSpeakers)
      ? body.numSpeakers
      : undefined;
  if (numSpeakers !== undefined && (numSpeakers < 1 || numSpeakers > 12)) {
    return NextResponse.json({ error: "numSpeakers must be between 1 and 12." }, { status: 400 });
  }
  const method = body.method === "text" ? "text" : "auto";

  const transcript = await readTranscript(id);
  if (!transcript) {
    return NextResponse.json({ error: "Transcript not found." }, { status: 404 });
  }
  if (transcript.segments.length === 0) {
    return NextResponse.json({ error: "Transcript is empty." }, { status: 409 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) =>
        controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));

      // Re-labeling rebuilds every line, so hand edits are replaced: snapshot the
      // current state first (Undo restores it) and reset line IDs / edit flags.
      const commit = async (updated: typeof transcript) => {
        await pushSnapshot(transcript, "Re-label speakers");
        const fresh = clearEditState(updated);
        await saveTranscript(fresh);
        send({ transcript: fresh });
      };

      const labelByText = async (reason?: string) => {
        if (reason) send({ notice: `${reason} Used text-only labeling (two speakers) instead.` });
        const segments = await labelSpeakers(unsplitSegments(transcript.segments).map(stripLineState), (pct) =>
          send({ progress: pct }),
        );
        const updated = {
          ...transcript,
          segments,
          speakers: ensureSpeakers({ ...transcript, segments, speakers: undefined }),
          labelMethod: "text" as const,
          labeledAt: new Date().toISOString(),
        };
        await commit(updated);
      };

      try {
        if (method === "text") {
          await labelByText();
        } else {
          const audioPath = await findAudioFile(id);
          if (!audioPath) {
            await labelByText("The session's audio file is missing, so voices can't be analysed.");
          } else {
            try {
              const { segments, speakers } = await diarizeTranscript(
                transcript.segments,
                audioPath,
                { numSpeakers, sessionId: id, onProgress: (pct) => send({ progress: pct }) },
              );
              const updated = {
                ...transcript,
                segments,
                speakers,
                labelMethod: "diarized" as const,
                labeledAt: new Date().toISOString(),
              };
              await commit(updated);
            } catch (e) {
              if (e instanceof DiarizeUnavailableError) await labelByText(e.message);
              else throw e;
            }
          }
        }
      } catch (e) {
        send({ error: e instanceof Error ? e.message : "Speaker labeling failed." });
      }
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
