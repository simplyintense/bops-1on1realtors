"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { FeedbackReason } from "@/realty/flow/match-status.ts";
import { ReasonPrompt } from "./reason-prompt";

/**
 * The "Not a lead" button on a request card (a WhatsApp request, or an Automatch lead's ask). It asks for a reason before
 * it saves (the same chips as Not a fit), then posts to Bops's own record (POST /api/realty/not-a-lead). The request then
 * leaves the matches, the search and the desk on the page refresh. Nothing here sends a message or touches the CRM.
 */
export function NotALeadButton({ requestId }: { requestId: string }) {
  const router = useRouter();
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function mark(reason: FeedbackReason, note: string) {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/realty/not-a-lead", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId, reason, ...(note ? { note } : {}) }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        setError(typeof body?.error === "string" ? body.error : `Couldn't save (HTTP ${r.status}).`);
        return;
      }
      setAsk(false);
      router.refresh();
    } catch {
      setError("Couldn't save. Try again in a minute.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 grid gap-1">
      <div>
        <button type="button" className="rt-chip" disabled={busy} onClick={() => setAsk(true)}>
          Not a lead
        </button>
      </div>
      {ask ? <ReasonPrompt busy={busy} heading="Why isn't it a lead?" onCancel={() => setAsk(false)} onConfirm={(reason, note) => void mark(reason, note)} /> : null}
      {error ? <p className="text-xs text-red-700">{error}</p> : null}
    </div>
  );
}
