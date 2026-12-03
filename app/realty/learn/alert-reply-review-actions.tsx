"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Approve or dismiss one pending agent reply to an Auto-Match alert. Owners only: the page hides these buttons otherwise, and the
 * route checks the owner gate. The POST is same-origin, so it takes the same CSRF check as the other desk writes. Approving marks
 * the review approved. It does not write a match status and does not change matching.
 */
export function AlertReplyReviewActions({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(action: "approve" | "dismiss") {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/realty/learn/alert-reply-review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        setError(typeof body?.error === "string" ? body.error : `Couldn't save (HTTP ${r.status}).`);
        return;
      }
      router.refresh();
    } catch {
      setError("Couldn't save. Try again in a minute.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" className="rt-chip" disabled={busy} onClick={() => send("approve")}>
        Approve
      </button>
      <button type="button" className="rt-chip" disabled={busy} onClick={() => send("dismiss")}>
        Dismiss
      </button>
      {error ? <span className="text-xs text-red-700">{error}</span> : null}
    </div>
  );
}
