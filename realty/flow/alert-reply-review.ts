import { scrubPhones, STATUS_LABEL, REASON_LABEL, type FeedbackReason, type MatchStatus } from "./match-status.ts";

/**
 * An agent's reply to an Auto-Match alert, filed as a review item for Teach (the store is realty/node/alert-reply-review.ts).
 * A reply is never applied as a match status and never taught: the row stays pending until an owner approves or dismisses it,
 * and approving only marks the row here. Matching, scoring, auto-send and learnFromFeedback do not read alert-reply-reviews.jsonl.
 * The parsed outcome (hint) is an optional label for the owner, never a decision. Portable: no node:*, no next, no bare process.
 */

/** One JSONL file under the intake root. */
export const ALERT_REPLY_REVIEW_FILE = "alert-reply-reviews.jsonl";
/** The agent's words are capped here; longer replies are cut, not dropped. */
export const REPLY_NOTE_MAX = 1000;

export type AlertReplyReviewStatus = "pending" | "approved" | "dismissed";

export type AlertReplyContext = {
  listingTitle: string | null;
  listingKey: string | null;
  askArea: string | null;
  listingArea: string | null;
  requestLine: string | null;
};

/** A hint from the words of the reply: a canned outcome and, for Not a fit, a reason. Shown to the owner, never acted on. */
export type AlertReplyHint = { status: MatchStatus; reason?: FeedbackReason };

export type AlertReplyReview = {
  id: string;
  /** Resend's email id: the key the webhook is idempotent on. Null for an import without one. */
  emailId: string | null;
  messageId: string | null;
  /** Null when the reply's token matched no sent alert and no request prefix was readable. */
  requestId: string | null;
  /** Null when the token matched no sent alert (the reply is still filed; the card says it is not matched). */
  listingKey: string | null;
  from: string | null;
  subject: string | null;
  note: string | null;
  hint?: AlertReplyHint;
  at: string;
  status: AlertReplyReviewStatus;
  context: AlertReplyContext;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
};

/** What a new filing carries: everything except the id, the status and the review fields. */
export type AlertReplyInput = Omit<AlertReplyReview, "id" | "status" | "reviewedBy" | "reviewedAt">;

export function blankAlertReplyContext(c: Partial<AlertReplyContext> = {}): AlertReplyContext {
  const clean = (v: string | null | undefined) => (v ?? "").trim() || null;
  return {
    listingTitle: clean(c.listingTitle),
    listingKey: clean(c.listingKey),
    askArea: clean(c.askArea),
    listingArea: clean(c.listingArea),
    requestLine: clean(c.requestLine),
  };
}

/** The agent's words for the review card: phone numbers scrubbed, runs of blank lines collapsed, capped at REPLY_NOTE_MAX. */
export function alertReplyNoteOf(text: string | null | undefined): string | null {
  const t = scrubPhones((text ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim());
  if (!t) return null;
  return t.length > REPLY_NOTE_MAX ? t.slice(0, REPLY_NOTE_MAX).trim() : t;
}

/** The words of a hint for the card, e.g. "Not a fit · Wrong area". Empty when there is no hint. */
export function alertReplyHintLabel(hint: AlertReplyHint | undefined): string {
  if (!hint) return "";
  const status = STATUS_LABEL[hint.status];
  return hint.reason ? `${status} · ${REASON_LABEL[hint.reason]}` : status;
}

type IdentityFields = Pick<AlertReplyReview, "emailId" | "messageId" | "requestId" | "listingKey" | "at" | "note">;

/**
 * The same reply again? The email id is the key when there is one, else the message id, else the whole identity
 * (request, listing, time and note). A repeat webhook therefore files nothing new.
 */
export function sameAlertReply(row: IdentityFields, input: IdentityFields): boolean {
  if (input.emailId) return row.emailId === input.emailId;
  if (input.messageId) return row.messageId === input.messageId;
  return (
    !row.emailId &&
    !row.messageId &&
    row.requestId === input.requestId &&
    row.listingKey === input.listingKey &&
    row.at === input.at &&
    row.note === input.note
  );
}
