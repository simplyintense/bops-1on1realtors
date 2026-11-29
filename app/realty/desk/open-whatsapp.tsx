"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * "Open in WhatsApp" on a lead card. The link is still a plain wa.me anchor: it opens in a new tab and does not record
 * anything. When the pair has no outcome yet, opening it also asks whether they sent the message. "Yes, I sent it" saves
 * Contacted; "Not a fit" saves Not a fit with no reason; "Not yet" closes the prompt and saves nothing. Once an outcome
 * is already set, this is only the link, so it never overwrites Viewing booked or any other mark. Nothing is sent from
 * here, and nothing is written to the CRM.
 */
export function OpenWhatsApp({
  requestId,
  listingKey,
  waUrl,
  hasFollow,
}: {
  requestId: string;
  listingKey: string;
  waUrl: string;
  hasFollow: boolean;
}) {
  const router = useRouter();
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(status: "contacted" | "not-a-fit") {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/realty/match-status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId, listingKey, status }),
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

  if (hasFollow) {
    return (
      <a href={waUrl} target="_blank" rel="noopener" className="rt-link">
        Open in WhatsApp
      </a>
    );
  }

  return (
    <span className="grid gap-1">
      <a href={waUrl} target="_blank" rel="noopener" className="rt-link" onClick={() => setAsk(true)}>
        Open in WhatsApp
      </a>
      {ask ? (
        <span className="mt-1 flex flex-wrap items-center gap-2">
          <span className="rt-muted text-xs">Did you send it?</span>
          <button type="button" className="rt-chip" disabled={busy} onClick={() => save("contacted")}>
            Yes, I sent it
          </button>
          <button type="button" className="rt-chip" disabled={busy} onClick={() => save("not-a-fit")}>
            Not a fit
          </button>
          <button type="button" className="rt-chip" disabled={busy} onClick={() => setAsk(false)}>
            Not yet
          </button>
        </span>
      ) : null}
      {error ? <span className="text-xs text-red-700">{error}</span> : null}
    </span>
  );
}
