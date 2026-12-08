"use client";

import { useEffect, useRef, useState } from "react";
import { Replace, Undo2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Text } from "@/components/ui/text";
import { patchTranscript, type UndoInfo } from "@/lib/transcribe/client";
import { ensureSpeakers, speakerName } from "@/lib/transcribe/speakers";
import type { TranscriptDoc } from "@/lib/transcribe/types";

const NEW_SPEAKER = "__new__";

/** Reverses the most recent change (text edit, speaker change, or re-label). */
export function UndoButton({
  undo,
  busy,
  onUndo,
}: {
  undo: UndoInfo | null;
  busy: boolean;
  onUndo: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onUndo}
      disabled={!undo || busy}
      title={undo ? `Undo: ${undo.label}` : "Nothing to undo"}
    >
      {busy ? <Spinner className="h-4 w-4 text-current" /> : <Undo2 className="h-4 w-4" aria-hidden="true" />}
      Undo
    </Button>
  );
}

/** Bar shown while lines are selected: move them all to one speaker. */
export function SelectionBar({
  sessionId,
  transcript,
  ids,
  onChange,
  onError,
  onClear,
}: {
  sessionId: string;
  transcript: TranscriptDoc;
  ids: string[];
  onChange: (doc: TranscriptDoc, undo: UndoInfo | null) => void;
  onError: (msg: string | null) => void;
  onClear: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const speakers = ensureSpeakers(transcript);

  async function assign(to: string) {
    setBusy(true);
    onError(null);
    try {
      const res = await patchTranscript(
        sessionId,
        to === NEW_SPEAKER ? { op: "assign", ids, newSpeaker: true } : { op: "assign", ids, to },
      );
      onChange(res.transcript, res.undo);
      onClear();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Could not change speaker.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      role="region"
      aria-label="Selected lines"
      className="flex w-fit max-w-full flex-wrap items-center gap-3 rounded-lg border border-border bg-surface-elevated px-4 py-2 shadow-lg"
    >
      <Text size="sm" className="font-medium">
        {ids.length} {ids.length === 1 ? "line" : "lines"} selected
      </Text>
      <Select value="" onValueChange={(v) => v && void assign(v)} disabled={busy}>
        <SelectTrigger className="w-44" aria-label="Assign the selected lines to a speaker">
          <SelectValue placeholder="Assign to…" />
        </SelectTrigger>
        <SelectContent>
          {speakers.map((sp) => (
            <SelectItem key={sp.id} value={sp.id}>{speakerName(transcript, sp.id)}</SelectItem>
          ))}
          <SelectItem value={NEW_SPEAKER}>New speaker…</SelectItem>
        </SelectContent>
      </Select>
      {busy && <Spinner className="h-4 w-4" />}
      <Button variant="ghost" size="sm" onClick={onClear} disabled={busy}>
        Clear selection
      </Button>
    </div>
  );
}

/** Find & replace across the whole transcript, with a live match count and preview. */
export function FindReplaceDialog({
  open,
  onOpenChange,
  sessionId,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  onChange: (doc: TranscriptDoc, undo: UndoInfo | null) => void;
}) {
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [preview, setPreview] = useState<{ matches: number; lines: { id: string; text: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  // Live preview (dry run) as the search changes.
  useEffect(() => {
    if (!open || !find) {
      setPreview(null);
      return;
    }
    const mine = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const res = await patchTranscript(sessionId, { op: "replace", find, replace, matchCase, wholeWord, dryRun: true });
        if (mine === seq.current) {
          setPreview({ matches: res.matches ?? 0, lines: res.lines ?? [] });
          setError(null);
        }
      } catch (e) {
        if (mine === seq.current) setError(e instanceof Error ? e.message : "Search failed.");
      }
    }, 250);
    return () => clearTimeout(t);
  }, [open, find, replace, matchCase, wholeWord, sessionId]);

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const res = await patchTranscript(sessionId, { op: "replace", find, replace, matchCase, wholeWord });
      onChange(res.transcript, res.undo);
      onOpenChange(false);
      setFind("");
      setReplace("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Replace failed.");
    } finally {
      setBusy(false);
    }
  }

  const lineCount = preview?.lines.length ?? 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Find and replace</DialogTitle>
          <DialogDescription>
            Fix a word or name everywhere in the transcript. You can undo it afterwards.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="fr-find" className="text-sm font-medium text-fg">Find</label>
            <Input id="fr-find" value={find} onChange={(e) => setFind(e.target.value)} autoFocus />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="fr-replace" className="text-sm font-medium text-fg">Replace with</label>
            <Input id="fr-replace" value={replace} onChange={(e) => setReplace(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-sm text-fg">
              <Checkbox checked={matchCase} onCheckedChange={(v) => setMatchCase(v === true)} />
              Match case
            </label>
            <label className="flex items-center gap-2 text-sm text-fg">
              <Checkbox checked={wholeWord} onCheckedChange={(v) => setWholeWord(v === true)} />
              Whole word
            </label>
          </div>
          {error && (
            <Alert variant="danger">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {preview && !error && (
            <div className="space-y-1.5" aria-live="polite">
              <Text size="sm" variant="muted">
                {preview.matches === 0
                  ? "No matches."
                  : `${preview.matches} ${preview.matches === 1 ? "match" : "matches"}${
                      lineCount < preview.matches ? ` (showing ${lineCount} lines)` : ""
                    }`}
              </Text>
              {preview.lines.length > 0 && (
                <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                  {preview.lines.map((l) => (
                    <li key={l.id} className="truncate text-xs text-fg-muted" title={l.text}>
                      {l.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
          <Button onClick={() => void apply()} disabled={busy || !find || !preview || preview.matches === 0}>
            {busy ? <Spinner className="h-4 w-4 text-current" /> : <Replace className="h-4 w-4" aria-hidden="true" />}
            Replace all
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Pins its children to the bottom of the window (review bar, selection bar).
 * Positioned with inline styles on purpose: the dev server's generated CSS can
 * lag behind new Tailwind classes, and this bar must never fall back to
 * sitting at the end of the page.
 */
export function BottomDock({ children }: { children: React.ReactNode }) {
  return (
    <>
      <div style={{ height: 112 }} aria-hidden="true" />
      <div
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 16,
          zIndex: 30,
          display: "flex",
          justifyContent: "center",
          padding: "0 24px",
          pointerEvents: "none",
        }}
      >
        <div style={{ pointerEvents: "auto", display: "flex", flexDirection: "column", alignItems: "center", gap: 8, maxWidth: "100%" }}>
          {children}
        </div>
      </div>
    </>
  );
}
