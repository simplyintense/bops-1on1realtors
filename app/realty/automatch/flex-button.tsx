"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * "Client is flexible on size" on a held size-flex match (the Automatch page and the desk's lead cards). Only after the agent has
 * checked with the client: it posts to /api/realty/size-flex, which releases every flex hold of that ask to review and send. Once
 * confirmed it shows who confirmed and when (the caller formats that text on the server), with an Undo that takes the confirm off
 * again. Nothing here sends a message or touches the CRM.
 */
export function SizeFlexControl({ requestId, listingKey, confirmed }: { requestId: string; listingKey: string; confirmed: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(clear: boolean) {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/realty/size-flex", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(clear ? { requestId, listingKey, clear: true } : { requestId, listingKey }),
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
    <div className="mt-2 grid gap-1 text-xs">
      {confirmed ? (
        <p className="flex flex-wrap items-center gap-2">
          <span>Client confirmed flexible on size · {confirmed}</span>
          <button type="button" className="rt-chip" disabled={busy} onClick={() => void save(true)}>
            Undo
          </button>
        </p>
      ) : (
        <>
          <div>
            <button type="button" className="rt-chip" disabled={busy} onClick={() => void save(false)}>
              Client is flexible on size
            </button>
          </div>
          <p className="rt-muted">Only after you&apos;ve checked with the client. This releases the match to review and send.</p>
        </>
      )}
      {error ? <p className="text-red-700">{error}</p> : null}
    </div>
  );
}
