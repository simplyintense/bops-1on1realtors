import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deskAdminAccess, staffEmail, exclusive, type Reply } from "./periskope-intake.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { scrubPhones, type FeedbackReason } from "../flow/match-status.ts";
import { parseReviewPost, type ReasonReview, type ReasonReviewContext, type ReasonReviewKind } from "../flow/reason-review.ts";
import { defaultIntakeRoot } from "./requests.ts";

/**
 * Pending desk reasons for Teach, and the approved record (realty/flow/reason-review.ts). One JSONL file under the intake
 * root: reason-reviews.jsonl. A row starts pending. Approve sets it to approved; dismiss sets it to dismissed. This file is
 * the approved-knowledge store. Matching, scores, auto-send and learnFromFeedback do not read it.
 *
 *   POST { id, action: "approve" | "dismiss" } → 200 { id, status, changed }
 *   400 bad body · 403 not an owner · 404 unknown id · 409 already reviewed the other way
 *   CSRF is the proxy's same-site write check (this path is not an open path), the same check as the other desk writes.
 */

export const REASON_REVIEW_FILE = "reason-reviews.jsonl";

export type NewReasonReview = {
  kind: ReasonReviewKind;
  requestId: string;
  reason: FeedbackReason;
  note: string | null;
  by: string | null;
  at: string;
  context: ReasonReviewContext;
};

const blank = (c: ReasonReviewContext): ReasonReviewContext => ({
  listingTitle: c.listingTitle?.trim() || null,
  listingKey: c.listingKey?.trim() || null,
  askArea: c.askArea?.trim() || null,
  listingArea: c.listingArea?.trim() || null,
  requestLine: c.requestLine?.trim() || null,
});

function fileOf(root: string): string {
  return join(root, REASON_REVIEW_FILE);
}

export function readReasonReviews(root: string): ReasonReview[] {
  const file = fileOf(root);
  if (!existsSync(file)) return [];
  const out: ReasonReview[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as ReasonReview;
      if (row && typeof row.id === "string" && (row.status === "pending" || row.status === "approved" || row.status === "dismissed")) out.push(row);
    } catch {
      // A torn line is skipped so one bad write doesn't hide the rest. New writes rewrite the whole file.
    }
  }
  return out;
}

function writeReasonReviews(root: string, rows: readonly ReasonReview[]): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(fileOf(root), rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "");
}

/** Appends one pending review. The caller already decided the write changed something, so a repeat outcome does not call this. */
export function addPendingReasonReview(root: string, item: NewReasonReview): ReasonReview {
  const note = item.note ? scrubPhones(item.note.trim()) || null : null;
  const row: ReasonReview = {
    id: `rr_${randomUUID()}`,
    kind: item.kind,
    requestId: item.requestId,
    reason: item.reason,
    ...(note ? { note } : {}),
    by: item.by,
    at: item.at,
    status: "pending",
    context: blank(item.context),
  };
  writeReasonReviews(root, [...readReasonReviews(root), row]);
  return row;
}

/** Pending rows, newest first, for the Teach page. */
export function pendingReasonReviews(root: string): ReasonReview[] {
  return readReasonReviews(root)
    .filter((r) => r.status === "pending")
    .sort((a, b) => b.at.localeCompare(a.at));
}

export type ReviewOptions = { env?: Env; root?: string; now?: () => Date };

/** Owner-only approve or dismiss. A pending row moves; the same action again changes nothing; the other action is refused. */
export async function decideReasonReview(request: Request, o: ReviewOptions = {}): Promise<Reply> {
  const env = o.env ?? runtimeEnv();
  const denied = await deskAdminAccess(request, env);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { status: 400, body: { error: "send JSON with id and action" } };
  }
  const parsed = parseReviewPost(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const by = await staffEmail(request, env);
  const at = (o.now?.() ?? new Date()).toISOString();
  const root = o.root ?? defaultIntakeRoot();
  const next = parsed.action === "approve" ? "approved" : "dismissed";
  return exclusive((): Reply => {
    const rows = readReasonReviews(root);
    const i = rows.findIndex((r) => r.id === parsed.id);
    if (i < 0) return { status: 404, body: { error: "That reason isn't waiting for review." } };
    const cur = rows[i];
    if (cur.status === next) return { status: 200, body: { id: cur.id, status: cur.status, changed: false } };
    if (cur.status !== "pending") return { status: 409, body: { error: "Already reviewed." } };
    const row: ReasonReview = { ...cur, status: next, reviewedBy: by, reviewedAt: at };
    writeReasonReviews(root, rows.map((r, j) => (j === i ? row : r)));
    return { status: 200, body: { id: row.id, status: row.status, changed: true } };
  });
}
