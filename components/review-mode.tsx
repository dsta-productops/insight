"use client";

import { useEffect, useRef } from "react";
import { ScanSearch, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";

/** Whether a key event came from somewhere the reviewer is typing or operating a control. */
function fromControl(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return true;
  if (t.closest('[role="combobox"],[role="listbox"],[role="option"],[role="menu"],[role="menuitem"],[role="dialog"]')) return true;
  return false;
}

export interface ReviewKeyActions {
  enabled: boolean;
  /** Every line ID, in transcript order. */
  order: string[];
  /** IDs of lines flagged for review, in transcript order. */
  flagged: string[];
  cursor: string | null;
  setCursor: (id: string) => void;
  /** Speaker IDs in the order they are numbered 1-9. */
  speakerIds: string[];
  onAssign: (lineId: string, speakerId: string) => void;
  onConfirm: (lineId: string) => void;
  onPlay: (lineId: string) => void;
  onEdit: (lineId: string) => void;
  onExit: () => void;
  /** Called with a short hint when a key can't do anything (e.g. no more flagged lines). */
  onHint: (msg: string | null) => void;
}

/**
 * Keyboard review: J/K (or arrows) move between lines, N / Shift+N jump to the next
 * / previous line to check, Space plays the line's audio, 1-9 give the line to that
 * speaker, Enter says "this speaker is right", E edits the text, Esc exits. Ignored
 * while typing in a field or using a dropdown or dialog.
 */
export function useReviewKeys(a: ReviewKeyActions) {
  // Always call the latest handlers without re-binding the window listener.
  const ref = useRef(a);
  ref.current = a;

  useEffect(() => {
    if (!a.enabled) return;
    function onKey(e: KeyboardEvent) {
      const s = ref.current;
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || fromControl(e)) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      // Enter/Space on a focused button should press that button, not act as a review key.
      if ((e.key === "Enter" || e.key === " ") && (tag === "BUTTON" || tag === "A")) return;
      const idx = s.cursor ? s.order.indexOf(s.cursor) : -1;
      const move = (i: number) => {
        const id = s.order[Math.min(Math.max(i, 0), s.order.length - 1)];
        if (id) s.setCursor(id);
      };
      const nextFlagged = (dir: 1 | -1) => {
        const cands = dir === 1
          ? s.flagged.filter((id) => s.order.indexOf(id) > idx)
          : s.flagged.filter((id) => s.order.indexOf(id) < idx).reverse();
        if (cands.length === 0) {
          s.onHint(dir === 1 ? "No more lines to check after this one." : "No earlier lines to check.");
          return;
        }
        s.onHint(null);
        s.setCursor(cands[0]);
      };
      let handled = true;
      const k = e.key;
      if (k === "j" || k === "ArrowDown") move(idx + 1);
      else if (k === "k" || k === "ArrowUp") move(idx - 1);
      else if (k === "n") nextFlagged(1);
      else if (k === "N") nextFlagged(-1);
      else if (k === " ") s.cursor && s.onPlay(s.cursor);
      else if (k === "Enter") s.cursor && s.onConfirm(s.cursor);
      else if (k === "e") s.cursor && s.onEdit(s.cursor);
      else if (k === "Escape") s.onExit();
      else if (/^[1-9]$/.test(k)) {
        const sp = s.speakerIds[Number(k) - 1];
        if (!sp) s.onHint(`There is no speaker ${k}.`);
        else if (s.cursor) s.onAssign(s.cursor, sp);
      } else handled = false;
      if (handled) {
        e.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [a.enabled]);
}

/** The panel shown during review: progress, the keys, and which number is which speaker. */
function Key({ children }: { children: React.ReactNode }) {
  return (
    <kbd
      className="rounded border border-border-strong font-mono text-xs text-fg-muted"
      style={{ padding: "0 6px", marginLeft: 8 }}
    >
      {children}
    </kbd>
  );
}

export function ReviewBar({
  remaining,
  hasConfidence,
  speakers,
  hint,
  canPlay,
  onNext,
  onExit,
}: {
  remaining: number;
  /** The transcript carries voice-match data, so lines can be flagged at all. */
  hasConfidence: boolean;
  speakers: { id: string; name: string }[];
  hint: string | null;
  canPlay: boolean;
  onNext: () => void;
  onExit: () => void;
}) {
  return (
    <div
      role="region"
      aria-label="Review mode"
      // Spacing is inline so it never depends on the generated CSS being current.
      style={{ display: "flex", flexDirection: "column", gap: 12, padding: "16px 20px" }}
      className="w-full max-w-3xl rounded-lg border border-border bg-surface-elevated shadow-lg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ScanSearch className="h-4 w-4 text-accent" aria-hidden="true" />
        <Text size="sm" className="font-medium">Review mode</Text>
        {hasConfidence ? (
          <Badge variant={remaining > 0 ? "warning" : "success"}>
            {remaining > 0 ? `${remaining} to check` : "Nothing left to check"}
          </Badge>
        ) : (
          <Badge variant="subtle">No confidence data</Badge>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button variant="outline" size="sm" onClick={onNext} disabled={remaining === 0}>
            Next to check<Key>N</Key>
          </Button>
          <Button variant="ghost" size="sm" onClick={onExit} aria-label="Exit review mode">
            <X className="h-4 w-4" aria-hidden="true" />
            Exit<Key>Esc</Key>
          </Button>
        </div>
      </div>
      <div
        className="flex flex-wrap items-center"
        style={{ columnGap: 20, rowGap: 6 }}
        title="All keys: J/K or arrows move · N / Shift+N next / previous to check · Space plays the line · 1-9 set speaker · Enter speaker is correct · E edit · Esc exit"
      >
        {canPlay && (
          <Text as="span" size="xs" variant="muted">
            Play this line<Key>Space</Key>
          </Text>
        )}
        <Text as="span" size="xs" variant="muted">
          Speaker is correct<Key>Enter</Key>
        </Text>
      </div>
      <div className="flex flex-wrap items-center" style={{ columnGap: 16, rowGap: 6 }}>
        <Text as="span" size="xs" variant="muted">Press to set speaker:</Text>
        {speakers.slice(0, 9).map((sp, i) => (
          <Text key={sp.id} as="span" size="xs">
            <kbd className="rounded border border-border-strong px-1 font-mono text-fg-muted" style={{ marginRight: 6 }}>{i + 1}</kbd>
            {sp.name}
          </Text>
        ))}
      </div>
      {!hasConfidence && (
        <Text size="xs" variant="subtle">
          This transcript was labeled before confidence data was kept. Re-label speakers to get lines to check; you can still
          step through every line.
        </Text>
      )}
      {hasConfidence && remaining === 0 && (
        <Text size="xs" variant="subtle">
          Flags can&apos;t tell when two people were merged into one speaker. If a speaker sounds like two voices, re-label
          with the number of speakers.
        </Text>
      )}
      {hint && <Text size="xs" className="text-warning" role="status">{hint}</Text>}
    </div>
  );
}
