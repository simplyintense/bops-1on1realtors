"use client";

import { useState } from "react";
import { FEEDBACK_REASONS, REASON_LABEL, REASON_NOTE_MAX, type FeedbackReason } from "@/realty/flow/match-status.ts";

/**
 * The reason an agent must pick before Not a fit or Not a lead is saved. The chips are FEEDBACK_REASONS (one list, shared
 * with the optional chips under an outcome). A chip is required. The note is optional, and required when the chip is Other:
 * trimmed, at most REASON_NOTE_MAX characters. Nothing here is saved; the caller posts on Confirm.
 */
export function ReasonPrompt({
  busy,
  heading,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  heading: string;
  onConfirm: (reason: FeedbackReason, note: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState<FeedbackReason | null>(null);
  const [note, setNote] = useState("");
  const trimmed = note.trim();
  const needsNote = reason === "other";
  const ready = !!reason && (!needsNote || trimmed.length > 0);

  return (
    <div className="mt-2 grid max-w-md gap-2">
      <p className="text-sm">{heading}</p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rt-muted text-xs">Reason (required)</span>
        {FEEDBACK_REASONS.map((r) => (
          <button key={r} type="button" className="rt-chip" aria-pressed={reason === r} disabled={busy} onClick={() => setReason(r)}>
            {REASON_LABEL[r]}
          </button>
        ))}
      </div>
      <label className="grid gap-1 text-xs">
        <span className="rt-muted">{needsNote ? "Note (required for Other)" : "Note (optional)"} · up to {REASON_NOTE_MAX} characters</span>
        <textarea className="rounded border px-2 py-1 text-sm" rows={2} maxLength={REASON_NOTE_MAX} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="rt-chip" disabled={busy || !ready} onClick={() => reason && onConfirm(reason, trimmed)}>
          Confirm
        </button>
        <button type="button" className="rt-chip" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
