import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deskAdminAccess, staffEmail, exclusive, type Reply } from "./periskope-intake.ts";
import { appendJsonl } from "./jsonl.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { parseReviewPost } from "../flow/reason-review.ts";
import {
  ALERT_REPLY_REVIEW_FILE,
  sameAlertReply,
  type AlertReplyInput,
  type AlertReplyReview,
} from "../flow/alert-reply-review.ts";
import { defaultIntakeRoot } from "./requests.ts";

/**
 * Agent replies to Auto-Match alerts, waiting on Teach: one JSONL file, alert-reply-reviews.jsonl, under the intake root.
 * A row starts pending. Approve marks it approved in this file; dismiss marks it dismissed. Nothing here writes a match
 * status, and nothing here is read by matching, scoring, auto-send or learnFromFeedback. Those read the match-status rows only.
 *
 *   POST { id, action: "approve" | "dismiss" } (owners only) → 200 { id, status, changed }
 *   400 bad body · 403 not an owner · 404 unknown id · 409 already reviewed the other way
 */

function fileOf(root: string): string {
  return join(root, ALERT_REPLY_REVIEW_FILE);
}

export function readAlertReplyReviews(root: string): AlertReplyReview[] {
  const file = fileOf(root);
  if (!existsSync(file)) return [];
  const out: AlertReplyReview[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as AlertReplyReview;
      if (row && typeof row.id === "string" && (row.status === "pending" || row.status === "approved" || row.status === "dismissed")) out.push(row);
    } catch {
      // A torn line is skipped so one bad write does not hide the rest.
    }
  }
  return out;
}

function rewrite(root: string, rows: readonly AlertReplyReview[]): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(fileOf(root), rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", { mode: 0o600 });
}

/** The row already filed for this reply, if any (the same reply again is not filed twice). */
export function findAlertReplyReview(root: string, input: AlertReplyInput): AlertReplyReview | null {
  return readAlertReplyReviews(root).find((r) => sameAlertReply(r, input)) ?? null;
}

/**
 * Files one pending review. Idempotent: a reply already filed (see sameAlertReply) returns that row with recorded false.
 * Callers that can race (the webhook) run this inside exclusive().
 */
export function fileAlertReplyReview(root: string, input: AlertReplyInput): { row: AlertReplyReview; recorded: boolean } {
  const found = findAlertReplyReview(root, input);
  if (found) return { row: found, recorded: false };
  const row: AlertReplyReview = { id: `ar_${randomUUID()}`, ...input, status: "pending" };
  appendJsonl(fileOf(root), JSON.stringify(row));
  return { row, recorded: true };
}

/** Pending rows, newest first, for the Teach page. */
export function pendingAlertReplyReviews(root: string): AlertReplyReview[] {
  return readAlertReplyReviews(root)
    .filter((r) => r.status === "pending")
    .sort((a, b) => b.at.localeCompare(a.at));
}

export type AlertReplyReviewOptions = { env?: Env; root?: string; now?: () => Date };

/** Owner-only approve or dismiss. The same action again changes nothing; the other action on a decided row is refused. */
export async function decideAlertReplyReview(request: Request, o: AlertReplyReviewOptions = {}): Promise<Reply> {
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
    const rows = readAlertReplyReviews(root);
    const i = rows.findIndex((r) => r.id === parsed.id);
    if (i < 0) return { status: 404, body: { error: "That reply isn't waiting for review." } };
    const cur = rows[i];
    if (cur.status === next) return { status: 200, body: { id: cur.id, status: cur.status, changed: false } };
    if (cur.status !== "pending") return { status: 409, body: { error: "Already reviewed." } };
    const row: AlertReplyReview = { ...cur, status: next, reviewedBy: by, reviewedAt: at };
    rewrite(root, rows.map((r, j) => (j === i ? row : r)));
    return { status: 200, body: { id: row.id, status: row.status, changed: true } };
  });
}
