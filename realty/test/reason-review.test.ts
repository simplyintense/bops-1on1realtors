import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_COOKIE, GATE_OPEN_PATHS, agentMayReach, gateConfig, makeSession, sameSiteWrite } from "../../lib/gate.ts";
import type { LiveRequest } from "../flow/live-match.ts";
import { listingKey } from "../flow/match-status.ts";
import { NOT_CONNECTED, type CrmSeam } from "../flow/crm-seam.ts";
import { interpret, postRecordOf } from "../flow/periskope.ts";
import type { MatchItem } from "../flow/recommendations.ts";
import { setMatchFollowUp } from "../node/match-status.ts";
import { setNotALead } from "../node/not-a-lead.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";
import { decideReasonReview, pendingReasonReviews, readReasonReviews } from "../node/reason-review.ts";

/**
 * Desk reasons waiting on Teach (realty/node/reason-review.ts). A Not a fit or Not a lead with a reason leaves a pending
 * row. Approve and dismiss are owners only. The approved row stays in reason-reviews.jsonl, which matching does not read.
 */

const NOW = new Date("2026-11-21T15:00:00.000Z");
const OWNER = "miles@1on1.example";
const AGENT = "kerry@1on1.example";
const TEACHER = "teach@1on1.example";
const PHONE = "+18685550101";
const GATE = {
  BOPS_LOGIN_GATE: "google",
  BOPS_GATE_SECRET: "x".repeat(40),
  BOPS_ALLOWED_EMAILS: "@1on1.example",
  GOOGLE_OAUTH_CLIENT_ID: "id",
  GOOGLE_OAUTH_CLIENT_SECRET: "secret",
  BOPS_PUBLIC_URL: "https://bops.example",
  BOPS_OWNER_EMAILS: OWNER,
  BOPS_TEACH_EMAILS: TEACHER,
};
const cfg = gateConfig(GATE);
if (!cfg || cfg === "misconfigured") throw new Error("test config");

const RENT: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: null, priceMax: 9000, currency: "TTD", monthly: true };
const ALPHA: MatchItem = { title: "Alpha Court", url: "https://example.com/listing/alpha", area: "Westmoorings", price: "TT$8,500", beds: 2, source: "Example Realty", reason: "Same area" };
const ASK = "Client looking for a 2 bed house in Maraval under 1.2M";

const SEAM: CrmSeam = { ...NOT_CONNECTED, connected: true, agents: async () => [{ id: 7, name: "Kerry", email: AGENT, phone: PHONE }] };

function seeded() {
  const root = mkdtempSync(join(tmpdir(), "reason-review-"));
  const store = new PeriskopeStore(root);
  const message = { messageId: "ask-1", chatId: "group-1@g.us", sender: "18685550101@c.us", senderName: "Test Agent", chatName: "Test Group", body: ASK, hasText: true, textOnly: true, fromMe: false, mediaUrls: [], sentAt: "2026-11-21T14:00:00.000Z" };
  store.reprojectObservation([postRecordOf({ message, phone: PHONE, interpretation: interpret(ASK), sentAt: message.sentAt })]);
  store.addLive({ messageId: "ask-1", chatId: "group-1@g.us", senderPhone: PHONE, receivedAt: message.sentAt, request: RENT, status: "matched", matchedAt: message.sentAt, matches: [ALPHA] });
  return { root, id: requestIdOf("ask-1"), key: listingKey(ALPHA) };
}

const session = (email: string) => makeSession(email, cfg);

async function postStatus(body: unknown, email: string, root: string) {
  return setMatchFollowUp(
    new Request("https://bops.example/api/realty/match-status", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${GATE_COOKIE}=${await session(email)}` },
      body: JSON.stringify(body),
    }),
    { env: GATE, root, now: () => NOW, seam: SEAM },
  );
}

async function postLead(body: unknown, email: string, root: string) {
  return setNotALead(
    new Request("https://bops.example/api/realty/not-a-lead", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${GATE_COOKIE}=${await session(email)}` },
      body: JSON.stringify(body),
    }),
    { env: GATE, root, now: () => NOW, seam: SEAM },
  );
}

async function review(body: unknown, email: string | null, root: string) {
  return decideReasonReview(
    new Request("https://bops.example/api/realty/learn/reason-review", {
      method: "POST",
      headers: { "content-type": "application/json", ...(email ? { cookie: `${GATE_COOKIE}=${await session(email)}` } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { env: GATE, root, now: () => NOW },
  );
}

test("Not a fit without a reason is refused; with a reason it is stored and a pending review is created, and Contacted does not create one", async () => {
  const { root, id, key } = seeded();
  assert.equal((await postStatus({ requestId: id, listingKey: key, status: "not-a-fit" }, AGENT, root)).status, 400);
  assert.equal(pendingReasonReviews(root).length, 0);
  assert.equal((await postStatus({ requestId: id, listingKey: key, status: "contacted" }, AGENT, root)).status, 200);
  assert.equal(pendingReasonReviews(root).length, 0, "Contacted does not queue a review");
  const saved = await postStatus({ requestId: id, listingKey: key, status: "not-a-fit", reason: "wrong-area", note: "  Too far, call +1 868 555 0101  " }, AGENT, root);
  assert.equal(saved.status, 200);
  const [row] = pendingReasonReviews(root);
  assert.equal(row.kind, "not-a-fit");
  assert.equal(row.reason, "wrong-area");
  assert.equal(row.note, "Too far, call [number]");
  assert.equal(row.by, AGENT);
  assert.equal(row.context.listingTitle, "Alpha Court");
  assert.match(row.context.requestLine ?? "", /2 bed apartment to rent in Westmoorings/);
  assert.equal(row.context.listingArea, "Westmoorings");
  const raw = readFileSync(join(root, "reason-reviews.jsonl"), "utf8");
  assert.doesNotMatch(raw, /555|868555|\+1868|Client looking/);
  assert.equal((await postStatus({ requestId: id, listingKey: key, status: "not-a-fit", reason: "wrong-area", note: "Too far, call +1 868 555 0101" }, OWNER, root)).body.changed, false);
  assert.equal(pendingReasonReviews(root).length, 1, "the same reason again does not queue another");
});

test("Not a lead saves the chosen reason and queues a pending review; the request text and phone stay out of it", async () => {
  const { root, id } = seeded();
  const saved = await postLead({ requestId: id, reason: "client-not-interested", note: "They said no" }, AGENT, root);
  assert.equal(saved.status, 200);
  assert.equal(new PeriskopeStore(root).kindOverrides()[0]?.reason, "client-not-interested");
  assert.equal(new PeriskopeStore(root).kindOverrides()[0]?.note, "They said no");
  const [row] = pendingReasonReviews(root);
  assert.equal(row.kind, "not-a-lead");
  assert.equal(row.reason, "client-not-interested");
  assert.equal(row.note, "They said no");
  assert.match(row.context.requestLine ?? "", /Westmoorings/);
  assert.doesNotMatch(JSON.stringify(row), /Client looking|5550101|\+1868/);
});

test("approve and dismiss are owner-only and CSRF-covered; a non-owner gets 403 and the row stays pending", async () => {
  const { root, id, key } = seeded();
  await postStatus({ requestId: id, listingKey: key, status: "not-a-fit", reason: "over-budget" }, AGENT, root);
  const pending = pendingReasonReviews(root)[0];
  assert.equal((await review({ id: pending.id, action: "approve" }, AGENT, root)).status, 403);
  assert.equal((await review({ id: pending.id, action: "dismiss" }, TEACHER, root)).status, 403);
  assert.equal((await review({ id: pending.id, action: "approve" }, null, root)).status, 401);
  assert.equal(pendingReasonReviews(root)[0].status, "pending");
  const approved = await review({ id: pending.id, action: "approve" }, OWNER, root);
  assert.deepEqual(approved.body, { id: pending.id, status: "approved", changed: true });
  assert.equal(pendingReasonReviews(root).length, 0);
  const kept = readReasonReviews(root)[0];
  assert.equal(kept.status, "approved");
  assert.equal(kept.reviewedBy, OWNER);
  assert.equal((await review({ id: pending.id, action: "approve" }, OWNER, root)).body.changed, false);
  assert.equal((await review({ id: pending.id, action: "dismiss" }, OWNER, root)).status, 409);
  assert.equal(readReasonReviews(root)[0].status, "approved", "a later dismiss does not undo an approval");

  const path = "/api/realty/learn/reason-review";
  assert.equal(GATE_OPEN_PATHS.has(path), false, "not an open path, so the proxy's same-site write check applies");
  assert.equal(agentMayReach(path, "POST"), false);
  assert.equal(agentMayReach(path, "POST", { teacher: true }), false);
  assert.equal(sameSiteWrite({ method: "POST", origin: "https://evil.example", secFetchSite: null, ours: (h) => h === "bops.example" }), false);
  assert.equal(sameSiteWrite({ method: "POST", origin: "https://bops.example", secFetchSite: null, ours: (h) => h === "bops.example" }), true);
  const proxy = readFileSync(new URL("../../proxy.ts", import.meta.url), "utf8");
  assert.match(proxy, /sameSiteWrite/);
  assert.match(proxy, /!GATE_OPEN_PATHS\.has\(path\)/);
});

test("dismiss drops a pending reason from the queue and keeps the row", async () => {
  const { root, id } = seeded();
  await postLead({ requestId: id, reason: "listing-unavailable", note: "Already gone" }, OWNER, root);
  const idOf = pendingReasonReviews(root)[0].id;
  const dismissed = await review({ id: idOf, action: "dismiss" }, OWNER, root);
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.changed, true);
  assert.equal(pendingReasonReviews(root).length, 0);
  assert.equal(readReasonReviews(root)[0].status, "dismissed");
  assert.equal((await review({ id: "rr_missing", action: "dismiss" }, OWNER, root)).status, 404);
  assert.equal((await review({ id: idOf }, OWNER, root)).status, 400);
  assert.equal((await review("not json", OWNER, root)).status, 400);
});

test("the desk prompts reuse FEEDBACK_REASONS, and matching does not read the review store", () => {
  const prompt = readFileSync(new URL("../../app/realty/desk/reason-prompt.tsx", import.meta.url), "utf8");
  const fit = readFileSync(new URL("../../app/realty/desk/follow-up-buttons.tsx", import.meta.url), "utf8");
  const lead = readFileSync(new URL("../../app/realty/desk/not-a-lead-button.tsx", import.meta.url), "utf8");
  const wa = readFileSync(new URL("../../app/realty/desk/open-whatsapp.tsx", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../app/realty/learn/page.tsx", import.meta.url), "utf8");
  const actions = readFileSync(new URL("../../app/realty/learn/reason-review-actions.tsx", import.meta.url), "utf8");
  assert.match(prompt, /FEEDBACK_REASONS\.map/);
  assert.match(prompt, /Reason \(required\)/);
  assert.match(prompt, /REASON_NOTE_MAX/);
  assert.doesNotMatch(prompt, /wrong-area|over-budget|client-not-interested/);
  assert.match(fit, /s === "not-a-fit" \? setAskFit\(true\)/);
  assert.match(fit, /ReasonPrompt/);
  assert.match(lead, /ReasonPrompt/);
  assert.doesNotMatch(lead, /window\.confirm/);
  assert.match(wa, /ReasonPrompt/);
  assert.match(page, /Reasons to review/);
  assert.match(page, /ReasonReviewActions/);
  assert.match(page.slice(page.indexOf("Reasons to review") - 180, page.indexOf("Reasons to review")), /owner \?/);
  for (const src of [prompt, fit, lead, wa, actions]) {
    assert.doesNotMatch(src, /Periskope/);
    assert.doesNotMatch(src, /\+?\d{7,}/);
  }
  const section = page.slice(page.indexOf("Reasons to review"), page.indexOf("What agents told us"));
  assert.doesNotMatch(section, /Periskope/);
  assert.doesNotMatch(section, /\+?\d{7,}/);
  const auto = readFileSync(new URL("../node/automatch.ts", import.meta.url), "utf8");
  const feedback = readFileSync(new URL("../flow/agent-feedback.ts", import.meta.url), "utf8");
  assert.match(auto, /learnFromFeedback\(/);
  assert.match(feedback, /export function learnFromFeedback/);
  assert.doesNotMatch(auto, /reason-review/);
  assert.doesNotMatch(feedback, /reason-review|reason-reviews/);
});
