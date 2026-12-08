"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpToLine, Check, Pencil, Scissors, X } from "lucide-react";
import { GlossaryText, type GlossaryTerm } from "@/components/glossary-text";
import { TurnSpeakerSelect } from "@/components/speaker-tools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { Text } from "@/components/ui/text";
import { Textarea } from "@/components/ui/textarea";
import { patchTranscript, type UndoInfo } from "@/lib/transcribe/client";
import { speakerRole } from "@/lib/transcribe/speakers";
import type { TranscriptDoc, TranscriptSegment } from "@/lib/transcribe/types";

function ts(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * One transcript line: timestamp, a speaker dropdown, the text, and the edit
 * affordances. Double-click the text (or use the pencil) to edit it in place:
 *   Enter saves · Shift+Enter splits at the cursor · Backspace at the very start
 *   merges into the previous line · Esc cancels.
 * Every change goes through the transcript-edit API, so it is undoable.
 */
export function TranscriptLine({
  sessionId,
  transcript,
  seg,
  index,
  showSpeaker,
  turnIds,
  onSeek,
  glossaryTerms,
  selected,
  anySelected,
  onToggleSelect,
  flagged = false,
  current = false,
  onActivate,
  editSignal = 0,
  onChange,
  onError,
}: {
  sessionId: string;
  transcript: TranscriptDoc;
  seg: TranscriptSegment;
  index: number;
  /** First line of a turn: show the speaker name above it. */
  showSpeaker: boolean;
  /** IDs of every line in this turn (used by the turn-level speaker dropdown). */
  turnIds: string[];
  onSeek?: (seconds: number) => void;
  glossaryTerms: GlossaryTerm[];
  selected: boolean;
  anySelected: boolean;
  /** Toggle this line in the selection; `range` = shift-click. */
  onToggleSelect: (id: string, range: boolean) => void;
  /** Voice match was weak: offer this line's speaker for a second look. */
  flagged?: boolean;
  /** Review mode's cursor is on this line. */
  current?: boolean;
  onActivate?: () => void;
  /** Bump to open the editor on this line (review mode's E key). */
  editSignal?: number;
  onChange: (doc: TranscriptDoc, undo: UndoInfo | null) => void;
  onError: (msg: string | null) => void;
}) {
  const id = seg.id ?? "";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(seg.text);
  const [busy, setBusy] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) {
      const el = areaRef.current;
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);

  function startEdit() {
    setDraft(seg.text);
    setEditing(true);
  }

  // Review mode's "E" key opens the editor on the current line.
  const lastSignal = useRef(editSignal);
  useEffect(() => {
    if (editSignal !== lastSignal.current) {
      lastSignal.current = editSignal;
      if (current) startEdit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editSignal]);

  async function run(body: Record<string, unknown>, closeOnSuccess = true) {
    setBusy(true);
    onError(null);
    try {
      const res = await patchTranscript(sessionId, body);
      onChange(res.transcript, res.undo);
      if (closeOnSuccess) setEditing(false);
    } catch (e) {
      onError(e instanceof Error ? e.message : "Could not save the change.");
    } finally {
      setBusy(false);
    }
  }

  const dirty = draft.replace(/\s+/g, " ").trim() !== seg.text;
  const save = () => (dirty ? run({ op: "edit", id, text: draft }) : setEditing(false));

  /** Character offset of the cursor in the whitespace-normalised, trimmed draft (what the server splits). */
  function caretOffset(): number {
    const el = areaRef.current;
    const pos = el ? el.selectionStart : draft.length;
    return draft.slice(0, pos).replace(/\s+/g, " ").replace(/^ /, "").length;
  }
  const split = () => run({ op: "split", id, at: caretOffset(), ...(dirty ? { text: draft } : {}) });
  const merge = () => run({ op: "merge", id, ...(dirty ? { text: draft } : {}) });

  const turnHeader = showSpeaker && seg.speaker && (
    <TurnSpeakerSelect
      sessionId={sessionId}
      transcript={transcript}
      speaker={seg.speaker}
      lineIds={turnIds}
      onChange={onChange}
      onError={onError}
      className={
        "mb-0.5 h-7 w-auto gap-1 border-0 bg-transparent px-1 text-xs font-medium shadow-none " +
        (speakerRole(transcript, seg.speaker) === "researcher" ? "text-accent" : "text-fg")
      }
    />
  );

  return (
    <div
      id={`line-${id}`}
      onClick={onActivate}
      // Padding is inline so it never depends on the generated CSS being current.
      style={{ padding: "8px 12px" }}
      className={
        "group flex gap-3 rounded-lg " +
        (current ? "bg-bg-muted ring-1 ring-accent " : selected ? "bg-bg-muted " : "hover:bg-bg-subtle ")
      }
    >
      <Checkbox
        checked={selected}
        onCheckedChange={() => undefined}
        onClick={(e) => {
          e.preventDefault();
          onToggleSelect(id, e.shiftKey);
        }}
        aria-label={`Select line ${index + 1}`}
        className={
          "mt-1.5 " +
          (anySelected ? "opacity-100" : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100")
        }
      />
      {onSeek ? (
        <button
          type="button"
          onClick={() => onSeek(seg.start)}
          title="Jump to this point in the audio"
          style={{ alignSelf: "flex-start" }}
          className="w-12 shrink-0 pt-1 text-left font-mono text-xs text-fg-subtle transition-colors hover:text-accent hover:underline"
        >
          {ts(seg.start)}
        </button>
      ) : (
        <Text as="span" size="xs" variant="subtle" style={{ alignSelf: "flex-start" }} className="w-12 shrink-0 pt-1 font-mono">
          {ts(seg.start)}
        </Text>
      )}
      <div className="min-w-0 flex-1">
        {turnHeader}
        {!showSpeaker && seg.speaker && (
          // Mid-turn line: a hover-only dropdown that moves JUST this line.
          <TurnSpeakerSelect
            sessionId={sessionId}
            transcript={transcript}
            speaker={seg.speaker}
            lineIds={[id]}
            scope="line"
            onChange={onChange}
            onError={onError}
            className="mb-0.5 h-6 w-auto gap-1 border-0 bg-transparent px-1 text-xs font-medium text-fg-subtle opacity-0 shadow-none focus-visible:opacity-100 group-hover:opacity-100"
          />
        )}
        {flagged && !editing && (
          <div className="mb-0.5 flex items-center gap-2">
            <Badge variant="warning" title="The voice was not a clear match for this speaker">Check speaker</Badge>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                void run({ op: "confirm", ids: [id] }, false);
              }}
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              Speaker is correct
            </Button>
          </div>
        )}
        {editing ? (
          <div className="space-y-2">
            <Textarea
              ref={areaRef}
              value={draft}
              rows={Math.max(2, Math.ceil(draft.length / 80))}
              disabled={busy}
              aria-label={`Edit line ${index + 1}`}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(false);
                } else if (e.key === "Enter" && e.shiftKey) {
                  e.preventDefault();
                  void split();
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                } else if (
                  e.key === "Backspace" &&
                  index > 0 &&
                  e.currentTarget.selectionStart === 0 &&
                  e.currentTarget.selectionEnd === 0
                ) {
                  e.preventDefault();
                  void merge();
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => void save()} disabled={busy || !draft.trim()}>
                {busy ? <Spinner className="h-4 w-4 text-current" /> : <Check className="h-4 w-4" aria-hidden="true" />}
                Save
              </Button>
              <Button variant="outline" size="sm" onClick={() => setEditing(false)} disabled={busy}>
                <X className="h-4 w-4" aria-hidden="true" />
                Cancel
              </Button>
              <Button variant="outline" size="sm" onClick={() => void split()} disabled={busy}>
                <Scissors className="h-4 w-4" aria-hidden="true" />
                Split at cursor
              </Button>
              {index > 0 && (
                <Button variant="outline" size="sm" onClick={() => void merge()} disabled={busy}>
                  <ArrowUpToLine className="h-4 w-4" aria-hidden="true" />
                  Merge with previous
                </Button>
              )}
              <Text as="span" size="xs" variant="subtle">
                Enter saves · Shift+Enter splits at the cursor · Esc cancels
              </Text>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-1">
            <Text size="sm" className="min-w-0 flex-1" onDoubleClick={startEdit}>
              <GlossaryText text={seg.text} terms={glossaryTerms} />
              {seg.edited && (
                <Text as="span" size="xs" variant="subtle" style={{ marginLeft: 12 }} title="You edited this line">
                  edited
                </Text>
              )}
            </Text>
            <Button
              variant="ghost"
              size="sm"
              onClick={startEdit}
              aria-label={`Edit line ${index + 1}`}
              className="h-6 w-6 shrink-0 p-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
