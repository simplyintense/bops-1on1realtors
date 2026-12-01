"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";

/** The optional detail boxes a question shows. */
export type AnswerField = "area" | "development" | "type" | "price";

/** What a saved answer did, as the server reports it (AnswerResult.saved). */
const SAVED: Record<string, string> = {
  alias: "Saved. Stored posts are read again.",
  rule: "Saved. Stored posts are read again.",
  "per-post": "Saved for this post only.",
  skipped: "Noted. It won't be asked again.",
  ignored: "Marked as not a listing. It's out of the queue.",
  "guess-rejected": "Guess dropped. It won't be used for matching.",
  "guess-promoted": "Saved. This place is taught now.",
};

/**
 * One Teach question with Yes and No, and an optional details box. POSTs /api/realty/learn/answer with the target (a queued post's
 * question, or a place name) and the answer. The server checks the question again and answers 400 with a plain reason when a Yes
 * needs an area. Teachers only: the page renders this for them only, and the route checks. Currency is TTD unless USD is picked.
 */
export function AnswerQuestion({
  target,
  question,
  fields,
  areas = [],
  areaHint,
}: {
  target: Record<string, unknown>;
  question: string;
  fields: readonly AnswerField[];
  areas?: readonly string[];
  areaHint?: string;
}) {
  const router = useRouter();
  const listId = useId();
  const [state, setState] = useState<{ status: "idle" | "saving" | "error" | "saved"; message?: string }>({ status: "idle" });

  async function answer(value: "yes" | "no", form: HTMLFormElement | null) {
    const f = form ? new FormData(form) : null;
    const text = (name: string) => String(f?.get(name) ?? "").trim() || null;
    const details = fields.includes("price")
      ? { price: text("price"), currency: text("currency") }
      : {};
    setState({ status: "saving" });
    try {
      const r = await fetch("/api/realty/learn/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...target,
          answer: value,
          details: {
            ...details,
            ...(fields.includes("area") ? { area: text("area") } : {}),
            ...(fields.includes("development") ? { development: text("development") } : {}),
            ...(fields.includes("type") ? { type: text("type") } : {}),
          },
        }),
      });
      const body = (await r.json().catch(() => ({}))) as { saved?: string; error?: string };
      if (!r.ok) return setState({ status: "error", message: body.error ?? `HTTP ${r.status}` });
      setState({ status: "saved", message: SAVED[body.saved ?? ""] ?? "Saved." });
      router.refresh();
    } catch {
      setState({ status: "error", message: "Didn't save. Try again." });
    }
  }

  const busy = state.status === "saving";
  return (
    <form className="grid gap-2 text-sm" onSubmit={(e) => e.preventDefault()}>
      <p className="font-medium">{question}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="rt-btn" disabled={busy} onClick={(e) => answer("yes", e.currentTarget.form)}>
          Yes
        </button>
        <button type="button" className="rt-btn" disabled={busy} onClick={(e) => answer("no", e.currentTarget.form)}>
          No
        </button>
        {state.message ? <span className="rt-muted text-xs">{state.message}</span> : null}
      </div>
      {fields.length ? (
        <details className="text-sm">
          <summary className="rt-muted cursor-pointer text-xs">Add details</summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {fields.includes("area") ? <input name="area" maxLength={80} list={listId} placeholder="Area or market" className="rt-field" aria-label="Area or market" /> : null}
            {fields.includes("development") ? <input name="development" maxLength={80} placeholder="Development (optional)" className="rt-field" aria-label="Development" /> : null}
            {fields.includes("type") ? <input name="type" maxLength={80} placeholder="Property type" className="rt-field" aria-label="Property type" /> : null}
            {fields.includes("price") ? (
              <>
                <input name="price" maxLength={14} inputMode="decimal" placeholder="Price (the figure)" className="rt-field" aria-label="Price" />
                <select name="currency" defaultValue="TTD" className="rt-field" aria-label="Currency">
                  <option value="TTD">TT$</option>
                  <option value="USD">US$</option>
                </select>
              </>
            ) : null}
          </div>
          {areas.length ? (
            <datalist id={listId}>
              {areas.map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
          ) : null}
          {areaHint ? <p className="rt-muted mt-2 text-xs">{areaHint}</p> : null}
        </details>
      ) : null}
      {state.status === "error" ? <p className="rt-notice rt-notice-error">{state.message}</p> : null}
    </form>
  );
}
