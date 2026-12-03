import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_COOKIE, gateConfig, makeSession } from "../../lib/gate.ts";
import { ALERT_REPLY_REVIEW_FILE, alertReplyHintLabel, blankAlertReplyContext, sameAlertReply, type AlertReplyInput } from "../flow/alert-reply-review.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import {
  decideAlertReplyReview,
  fileAlertReplyReview,
  pendingAlertReplyReviews,
  readAlertReplyReviews,
} from "../node/alert-reply-review.ts";

/**
 * Agent replies to Auto-Match alerts, filed for Teach (realty/node/alert-reply-review.ts). Approve and dismiss change only the
 * review file. They never write a match status, and the review file is not read by matching or scoring.
 */

const NOW = new Date("2026-12-03T14:00:00.000Z");
const OWNER = "miles@1on1.example";
const AGENT = "kerry@1on1.example";
const GATE = {
  BOPS_LOGIN_GATE: "google",
  BOPS_GATE_SECRET: "x".repeat(40),
  BOPS_ALLOWED_EMAILS: "@1on1.example",
  GOOGLE_OAUTH_CLIENT_ID: "id",
  GOOGLE_OAUTH_CLIENT_SECRET: "secret",
  BOPS_PUBLIC_URL: "https://bops.example",
  BOPS_OWNER_EMAILS: OWNER,
  BOPS_TEACH_EMAILS: "",
};
const cfg = gateConfig(GATE);
if (!cfg || cfg === "misconfigured") throw new Error("test config");
const session = (email: string) => makeSession(email, cfg);

const REQUEST = "aaaaaaaaaaaaaaaaaaaaaaaa";
const LISTING = "url:https://1on1realtors.com/property/example-maraval-3bed-1234";

function input(over: Partial<AlertReplyInput> = {}): AlertReplyInput {
  return {
    emailId: "em_1",
    messageId: "<m1@example.test>",
    requestId: REQUEST,
    listingKey: LISTING,
    from: AGENT,
    subject: "Re: 1on1 Auto-Match Alert: 3 bed in Maraval",
    note: "Need to write owner is only renting for Carnival.",
    at: NOW.toISOString(),
    context: blankAlertReplyContext({ listingKey: LISTING, listingTitle: "Example 3 bed", askArea: "Maraval" }),
    ...over,
  };
}

/** Every file in the root except the review file, by content. Used to show that nothing else changed. */
function otherFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(root)) {
    if (name === ALERT_REPLY_REVIEW_FILE) continue;
    const full = join(root, name);
    if (statSync(full).isFile()) out[name] = readFileSync(full, "utf8");
  }
  return out;
}

async function decide(email: string, id: string, action: "approve" | "dismiss", root: string) {
  return decideAlertReplyReview(
    new Request("https://bops.example/api/realty/learn/alert-reply-review", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${GATE_COOKIE}=${await session(email)}` },
      body: JSON.stringify({ id, action }),
    }),
    { env: GATE, root, now: () => new Date("2026-12-03T15:00:00.000Z") },
  );
}

test("approve marks the review approved and dismiss drops it from the pending list, changing only the review file", async () => {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-review-"));
  new PeriskopeStore(root).recordAutomatchAlertSent([{ requestId: REQUEST, listingKey: LISTING, at: NOW.toISOString(), kind: "sent" }]);
  const a = fileAlertReplyReview(root, input({ emailId: "em_a", note: "Contacted, left a voicemail." })).row;
  const b = fileAlertReplyReview(root, input({ emailId: "em_b", messageId: "<m2>", note: "Need to write owner is only renting." })).row;
  const before = otherFiles(root);

  const approved = await decide(OWNER, a.id, "approve", root);
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.body, { id: a.id, status: "approved", changed: true });
  const dismissed = await decide(OWNER, b.id, "dismiss", root);
  assert.equal(dismissed.status, 200);

  const rows = readAlertReplyReviews(root);
  assert.equal(rows.find((r) => r.id === a.id)?.status, "approved");
  assert.equal(rows.find((r) => r.id === a.id)?.reviewedBy, OWNER);
  assert.equal(rows.find((r) => r.id === b.id)?.status, "dismissed");
  assert.deepEqual(pendingAlertReplyReviews(root), [], "neither row is still pending");
  assert.deepEqual(otherFiles(root), before, "match status and every other file are untouched");
  assert.equal(new PeriskopeStore(root).matchStatuses().length, 0);
});

test("approve again changes nothing, and the other action on a decided row is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-review-"));
  const a = fileAlertReplyReview(root, input()).row;
  assert.equal((await decide(OWNER, a.id, "approve", root)).status, 200);
  const again = await decide(OWNER, a.id, "approve", root);
  assert.deepEqual(again.body, { id: a.id, status: "approved", changed: false });
  const flip = await decide(OWNER, a.id, "dismiss", root);
  assert.equal(flip.status, 409);
});

test("only owners may decide; a signed-in agent is refused and the row stays pending", async () => {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-review-"));
  const a = fileAlertReplyReview(root, input()).row;
  const r = await decide(AGENT, a.id, "approve", root);
  assert.equal(r.status, 403);
  assert.equal(pendingAlertReplyReviews(root).length, 1);
});

test("an unknown id is 404 and a bad action is 400", async () => {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-review-"));
  fileAlertReplyReview(root, input());
  assert.equal((await decide(OWNER, "ar_missing", "approve", root)).status, 404);
  const a = fileAlertReplyReview(root, input({ emailId: "em_z" })).row;
  const bad = await decideAlertReplyReview(
    new Request("https://bops.example/api/realty/learn/alert-reply-review", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${GATE_COOKIE}=${await session(OWNER)}` },
      body: JSON.stringify({ id: a.id, action: "delete" }),
    }),
    { env: GATE, root },
  );
  assert.equal(bad.status, 400);
});

test("a reply is filed once: the same email id, or the same message id, or the same identity, is not filed again", () => {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-review-"));
  const first = fileAlertReplyReview(root, input());
  assert.equal(first.recorded, true);
  assert.equal(fileAlertReplyReview(root, input({ note: "a different note" })).recorded, false, "same email id is the same reply");
  assert.equal(fileAlertReplyReview(root, input({ emailId: null, messageId: "<m1@example.test>" })).recorded, false, "same message id");
  const identity = input({ emailId: null, messageId: null, at: "2026-12-03T14:30:00.000Z", note: "Viewing booked" });
  assert.equal(fileAlertReplyReview(root, identity).recorded, true);
  assert.equal(fileAlertReplyReview(root, identity).recorded, false, "same request, listing, time and note");
  assert.equal(readAlertReplyReviews(root).length, 2);
});

test("sameAlertReply keys on the email id first, then the message id, then the whole identity", () => {
  const row = { ...input(), id: "ar_1", status: "pending" as const, context: blankAlertReplyContext() };
  assert.equal(sameAlertReply(row, input({ emailId: "em_1", note: "x" })), true);
  assert.equal(sameAlertReply(row, input({ emailId: "em_2" })), false);
  assert.equal(sameAlertReply(row, input({ emailId: null, messageId: "<m1@example.test>" })), true);
  assert.equal(sameAlertReply({ ...row, emailId: null, messageId: null }, input({ emailId: null, messageId: null })), true);
});

test("the hint label reads the outcome and, for Not a fit, the reason", () => {
  assert.equal(alertReplyHintLabel(undefined), "");
  assert.equal(alertReplyHintLabel({ status: "already-in-touch" }), "Already in touch");
  assert.equal(alertReplyHintLabel({ status: "not-a-fit", reason: "other" }), "Not a fit · Other");
});
