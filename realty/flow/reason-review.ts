import { parseFeedback, REASON_NOTE_MAX, REQUEST_ID, type FeedbackReason } from "./match-status.ts";

/**
 * A desk reason (Not a fit, or Not a lead) waiting for an owner on Teach, and the same row once they approve or dismiss it.
 * Approving records the row as approved in this store. Nothing here is read by matching, scoring, or learnFromFeedback: those
 * three rules stay on the match-status rows alone. Portable: no node:*, no next, no bare process.
 */

export const REVIEW_ACTIONS = ["approve", "dismiss"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export type ReasonReviewKind = "not-a-fit" | "not-a-lead";
export type ReasonReviewStatus = "pending" | "approved" | "dismissed";

/** Listing and request facts for the Teach card. Structured fields only: never a message body and never a phone number. */
export type ReasonReviewContext = {
  listingTitle: string | null;
  listingKey: string | null;
  askArea: string | null;
  listingArea: string | null;
  requestLine: string | null;
};

export type ReasonReview = {
  id: string;
  kind: ReasonReviewKind;
  requestId: string;
  reason: FeedbackReason;
  note?: string;
  by: string | null;
  at: string;
  status: ReasonReviewStatus;
  context: ReasonReviewContext;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
};

/** A one-line description of a request from its structured facts. Empty when none of them are set. */
export function requestLineOf(r: { area?: string | null; beds?: number | null; type?: string | null; intent?: "buy" | "rent" | null }): string | null {
  const area = r.area?.trim() || null;
  const type = r.type?.trim() || null;
  const bits = [r.beds != null ? `${r.beds} bed` : null, type, r.intent === "rent" ? "to rent" : r.intent === "buy" ? "to buy" : null, area ? `in ${area}` : null].filter((x): x is string => !!x);
  return bits.length ? bits.join(" ") : null;
}

export type NotALeadPost =
  | { requestId: string; clear: true }
  | { requestId: string; clear: false; reason: FeedbackReason; note: string | null };

/**
 * POST /api/realty/not-a-lead: { requestId, reason, note? } or { requestId, clear: true }. Setting the flag requires a
 * FEEDBACK_REASONS chip (and a note when the chip is Other). Clearing does not. The note is trimmed and at most
 * REASON_NOTE_MAX characters.
 */
export function parseNotALeadPost(body: unknown): { ok: true; post: NotALeadPost } | { ok: false; error: string } {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!b) return { ok: false, error: "send JSON with requestId" };
  if (typeof b.requestId !== "string" || !REQUEST_ID.test(b.requestId)) return { ok: false, error: "requestId isn't valid" };
  if (b.clear === true) return { ok: true, post: { requestId: b.requestId, clear: true } };
  const feedback = parseFeedback(b.reason, b.note, { required: true, noteMax: REASON_NOTE_MAX });
  if (!feedback.ok) return feedback;
  if (!feedback.feedback.reason) return { ok: false, error: "Pick a reason." };
  return { ok: true, post: { requestId: b.requestId, clear: false, reason: feedback.feedback.reason, note: feedback.feedback.note } };
}

/** POST /api/realty/learn/reason-review: { id, action } with action approve or dismiss. */
export function parseReviewPost(body: unknown): { ok: true; id: string; action: ReviewAction } | { ok: false; error: string } {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!b) return { ok: false, error: "send JSON with id and action" };
  if (typeof b.id !== "string" || !b.id || b.id.length > 80) return { ok: false, error: "id isn't valid" };
  if (b.action !== "approve" && b.action !== "dismiss") return { ok: false, error: "action must be approve or dismiss" };
  return { ok: true, id: b.id, action: b.action };
}
