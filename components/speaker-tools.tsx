"use client";

import { useState } from "react";
import { Users } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Heading } from "@/components/ui/heading";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Text } from "@/components/ui/text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { patchTranscript, type UndoInfo } from "@/lib/transcribe/client";
import { ensureSpeakers, speakerName } from "@/lib/transcribe/speakers";
import type { SpeakerRole, TranscriptDoc } from "@/lib/transcribe/types";

const NEW_SPEAKER = "__new__";
const ROLE_NONE = "__none__";
const ROLE_LABEL: Record<SpeakerRole, string> = {
  researcher: "Researcher",
  participant: "Participant",
  other: "Other",
};

/** PATCH one speaker edit; resolves to the updated transcript (and a new speaker's id for "add"). */
async function patchSpeakers(
  sessionId: string,
  body: Record<string, unknown>,
): Promise<{ transcript: TranscriptDoc; id?: string }> {
  const r = await fetch(`/api/sessions/${sessionId}/speakers`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.error ?? `Could not update speakers (${r.status}).`);
  return json;
}

/**
 * Asks how many people are in the recording before running voice labeling. The
 * count is optional — blank lets the tool estimate it — but a known count is
 * noticeably more reliable, so it is offered up front.
 */
export function LabelSpeakersDialog({
  open,
  onOpenChange,
  hasLabels,
  hasEdits = false,
  onStart,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasLabels: boolean;
  /** The reviewer has hand-edited lines; re-labeling would replace those edits. */
  hasEdits?: boolean;
  onStart: (numSpeakers?: number) => void;
}) {
  const [count, setCount] = useState("");
  const n = count.trim() === "" ? undefined : Number(count);
  const invalid = n !== undefined && (!Number.isInteger(n) || n < 1 || n > 12);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{hasLabels ? "Re-label speakers" : "Label speakers"}</DialogTitle>
          <DialogDescription>
            Voices in the recording are matched to the transcript, so this works for any number of
            speakers. If you know how many people spoke, enter it — the result is more reliable.
          </DialogDescription>
        </DialogHeader>
        {hasEdits && (
          <Alert variant="warning">
            <AlertDescription>
              You have edited lines or speakers by hand. Re-labeling rebuilds the transcript lines and replaces those
              edits. You can undo it afterwards.
            </AlertDescription>
          </Alert>
        )}
        <div className="space-y-1.5">
          <label htmlFor="speaker-count" className="text-sm font-medium text-fg">
            Number of speakers
          </label>
          <Input
            id="speaker-count"
            inputMode="numeric"
            placeholder="Estimate automatically"
            value={count}
            onChange={(e) => setCount(e.target.value)}
            aria-invalid={invalid}
          />
          {invalid && (
            <Text size="xs" className="text-danger">
              Enter a whole number from 1 to 12, or leave blank.
            </Text>
          )}
          {hasLabels && (
            <Text size="xs" variant="muted">
              Re-running replaces the current labels, including names you typed.
            </Text>
          )}
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
          <Button
            disabled={invalid}
            onClick={() => {
              onOpenChange(false);
              onStart(n);
            }}
          >
            Start
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Speaker table: rename, set a role, or merge a speaker the diarizer wrongly
 * split into two. Every edit goes through the API and hands back the updated
 * transcript.
 */
export function SpeakerPanel({
  sessionId,
  transcript,
  onChange,
}: {
  sessionId: string;
  transcript: TranscriptDoc;
  onChange: (doc: TranscriptDoc) => void;
}) {
  const speakers = ensureSpeakers(transcript);
  const [error, setError] = useState<string | null>(null);
  const [pendingMerge, setPendingMerge] = useState<{ from: string; to: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const counts = new Map<string, number>();
  for (const s of transcript.segments) if (s.speaker) counts.set(s.speaker, (counts.get(s.speaker) ?? 0) + 1);

  async function run(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const { transcript: next } = await patchSpeakers(sessionId, body);
      onChange(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update speakers.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Users className="h-4 w-4 text-fg-muted" aria-hidden="true" />
        <Heading as="h2" size="md">Speakers</Heading>
        <Badge variant="outline">{speakers.length}</Badge>
        {transcript.labelMethod === "text" && (
          <Badge variant="outline">text-only labels</Badge>
        )}
      </div>
      <Text size="xs" variant="muted">
        Labels come from voices and can be wrong. Rename people, set roles, merge a person who was
        split into two, or change a turn&apos;s speaker in the transcript below.
      </Text>
      {error && (
        <Alert variant="danger">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ul className="space-y-2">
        {speakers.map((sp) => (
          <li key={sp.id} className="flex flex-wrap items-center gap-2">
            <Input
              key={`${sp.id}:${sp.name ?? ""}`}
              className="w-44"
              aria-label={`Name for ${speakerName(transcript, sp.id)}`}
              defaultValue={sp.name ?? ""}
              placeholder={speakerName({ speakers: undefined }, sp.id)}
              maxLength={80}
              disabled={busy}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== (sp.name ?? "")) void run({ op: "rename", id: sp.id, name: v });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
            />
            <Select
              value={sp.role ?? ROLE_NONE}
              onValueChange={(v) =>
                void run({ op: "rename", id: sp.id, role: v === ROLE_NONE ? null : v })
              }
              disabled={busy}
            >
              <SelectTrigger className="w-36" aria-label={`Role for ${speakerName(transcript, sp.id)}`}>
                <span className="truncate">{sp.role ? ROLE_LABEL[sp.role] : "No role"}</span>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ROLE_NONE}>No role</SelectItem>
                {(Object.keys(ROLE_LABEL) as SpeakerRole[]).map((r) => (
                  <SelectItem key={r} value={r}>{ROLE_LABEL[r]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Text as="span" size="xs" variant="muted" className="w-20">
              {counts.get(sp.id) ?? 0} segments
            </Text>
            {speakers.length > 1 && (
              <Select
                value=""
                onValueChange={(to) => to && setPendingMerge({ from: sp.id, to })}
                disabled={busy}
              >
                <SelectTrigger className="w-44" aria-label={`Merge ${speakerName(transcript, sp.id)} into another speaker`}>
                  <SelectValue placeholder="Merge into…" />
                </SelectTrigger>
                <SelectContent>
                  {speakers
                    .filter((o) => o.id !== sp.id)
                    .map((o) => (
                      <SelectItem key={o.id} value={o.id}>{speakerName(transcript, o.id)}</SelectItem>
                    ))}
                </SelectContent>
              </Select>
            )}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={pendingMerge !== null}
        onOpenChange={(o) => !o && setPendingMerge(null)}
        title="Merge speakers?"
        description={
          pendingMerge
            ? `Every turn by ${speakerName(transcript, pendingMerge.from)} will be assigned to ${speakerName(transcript, pendingMerge.to)}. ${speakerName(transcript, pendingMerge.from)} will be removed.`
            : ""
        }
        confirmLabel="Merge"
        busy={busy}
        onConfirm={async () => {
          if (!pendingMerge) return;
          await run({ op: "merge", from: pendingMerge.from, to: pendingMerge.to });
          setPendingMerge(null);
        }}
      />
    </Card>
  );
}

/**
 * A speaker dropdown for one or more transcript lines: pick another speaker to
 * move every line in `lineIds` (a whole turn, or a single line), or create a new
 * one. Goes through the shared transcript-edit API, so it is undoable.
 */
export function TurnSpeakerSelect({
  sessionId,
  transcript,
  speaker,
  lineIds,
  scope = "turn",
  onChange,
  onError,
  className,
}: {
  sessionId: string;
  transcript: TranscriptDoc;
  speaker: string;
  lineIds: string[];
  /** Wording for assistive tech: moves the whole "turn" or just this "line". */
  scope?: "turn" | "line";
  onChange: (doc: TranscriptDoc, undo: UndoInfo | null) => void;
  onError: (msg: string | null) => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const speakers = ensureSpeakers(transcript);

  async function pick(to: string) {
    if (to === speaker) return;
    setBusy(true);
    onError(null);
    try {
      const res = await patchTranscript(
        sessionId,
        to === NEW_SPEAKER ? { op: "assign", ids: lineIds, newSpeaker: true } : { op: "assign", ids: lineIds, to },
      );
      onChange(res.transcript, res.undo);
    } catch (e) {
      onError(e instanceof Error ? e.message : "Could not change speaker.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Select value={speaker} onValueChange={(v) => v && void pick(v)} disabled={busy}>
      <SelectTrigger
        aria-label={`Speaker for this ${scope}: ${speakerName(transcript, speaker)}. Change it.`}
        className={className}
      >
        <span className="truncate">{speakerName(transcript, speaker)}</span>
      </SelectTrigger>
      <SelectContent>
        {speakers.map((sp) => (
          <SelectItem key={sp.id} value={sp.id}>{speakerName(transcript, sp.id)}</SelectItem>
        ))}
        <SelectItem value={NEW_SPEAKER}>New speaker…</SelectItem>
      </SelectContent>
    </Select>
  );
}
