import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALERT_REPLY_DNS_REQUIRED,
  ALERT_REPLY_DOMAIN_DEFAULT,
  agentWordsOf,
  alertReplyAddress,
  alertReplyDomain,
  alertReplyEnabled,
  parseAlertReply,
  tokenFromAddress,
  tokensFromAddresses,
} from "../flow/automatch-alert-reply.ts";
import { handleAlertReplyWebhook, inboundMailOf, emailIdOf, listingKeyFromToken, replyTokenOf, webhookAuthorized } from "../node/automatch-alert-reply.ts";
import { GATE_OPEN_PATHS } from "../../lib/gate.ts";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { readAlertReplyReviews } from "../node/alert-reply-review.ts";
import { RESEND_USER_AGENT } from "../node/automatch-alert-resend.ts";
import { ALERT_REPLY_REVIEW_FILE, alertReplyNoteOf } from "../flow/alert-reply-review.ts";

test("reply receiving is off by default, and the root domain is never used", () => {
  assert.equal(alertReplyEnabled({}), false);
  assert.equal(alertReplyEnabled({ AUTOMATCH_ALERT_REPLY_ENABLED: "1" }), true);
  assert.equal(alertReplyDomain({}), ALERT_REPLY_DOMAIN_DEFAULT);
  assert.equal(alertReplyDomain({ AUTOMATCH_ALERT_REPLY_DOMAIN: "1on1realtors.com" }), ALERT_REPLY_DOMAIN_DEFAULT);
  assert.equal(ALERT_REPLY_DNS_REQUIRED.name, "reply.1on1realtors.com");
  assert.equal(ALERT_REPLY_DNS_REQUIRED.value, "inbound.resend.com");
  assert.ok(!ALERT_REPLY_DNS_REQUIRED.note.toLowerCase().includes("enable receiving on 1on1realtors.com"));
  assert.match(ALERT_REPLY_DNS_REQUIRED.note, /Do not enable Resend receiving/);
});

test("tokenFromAddress reads am+token on the reply subdomain, never the root", () => {
  const token = "aaaaaaaaaaaaaaaaaaaaaaaabbbbbbbb";
  assert.equal(tokenFromAddress(alertReplyAddress(token)), token);
  assert.equal(tokenFromAddress(`Name <${alertReplyAddress(token)}>`), token);
  assert.equal(tokenFromAddress(`am+${token}@1on1realtors.com`), null);
  assert.equal(tokensFromAddresses([alertReplyAddress(token), "admin@1on1realtors.com"]).length, 1);
});

test("parseAlertReply: statuses and Not-a-fit reasons", () => {
  assert.equal(parseAlertReply("Contacted, left a voicemail.")?.status, "contacted");
  assert.equal(parseAlertReply("Viewing booked for Thursday")?.status, "viewing-booked");
  assert.equal(parseAlertReply("Already in touch with this client")?.status, "already-in-touch");
  assert.equal(parseAlertReply("Closed")?.status, "closed");
  const fit = parseAlertReply("Not a fit — wrong area, they want the north coast.");
  assert.equal(fit?.status, "not-a-fit");
  assert.equal(fit?.reason, "wrong-area");
  assert.equal(parseAlertReply("Not a fit, another 1on1 agent already has this.")?.reason, "another-1on1-agent");
  assert.equal(parseAlertReply("Not a fit, already with another agent")?.reason, "already-with-another-agent");
  assert.equal(parseAlertReply("Not a fit, listing unavailable or sold")?.reason, "listing-unavailable");
  assert.equal(parseAlertReply("Thanks") , null);
  assert.equal(parseAlertReply("Not a good fit")?.status, "not-a-fit");
});

test("replyTokenOf recovers the listing from sent keys", () => {
  const secret = "test-secret-for-hmac";
  const requestId = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const listingKey = "url:https://1on1realtors.com/property/example";
  const token = replyTokenOf(requestId, listingKey, secret);
  const found = listingKeyFromToken(token, [{ requestId, listingKey }, { requestId, listingKey: "url:other" }], secret);
  assert.deepEqual(found, { requestId, listingKey });
  assert.equal(listingKeyFromToken(token, [{ requestId: "bbbbbbbbbbbbbbbbbbbbbbbb", listingKey }], secret), null);
});

test("webhookAuthorized requires the exact secret", () => {
  const env = { AUTOMATCH_ALERT_REPLY_SECRET: "s3cret" };
  const ok = new Request("https://bop.1on1realtors.com/api/realty/automatch-alert-reply", { headers: { authorization: "Bearer s3cret" } });
  const bad = new Request("https://bop.1on1realtors.com/api/realty/automatch-alert-reply", { headers: { authorization: "Bearer no" } });
  assert.equal(webhookAuthorized(ok, env), true);
  assert.equal(webhookAuthorized(bad, env), false);
  assert.equal(webhookAuthorized(ok, {}), false);
});

test("the reply webhook is an open path, so Resend can reach it without a staff session", () => {
  const path = "/api/realty/automatch-alert-reply";
  assert.equal(GATE_OPEN_PATHS.has(path), true);
  assert.equal(GATE_OPEN_PATHS.has(`${path}/extra`), false);
});

/* ---------- Replies are filed as review items (no match status is written) ---------- */

const SECRET = "reply-test-secret";
/** A made-up receiving key for the fake Resend GET. */
const RECEIVING_KEY = "test-receiving-key";
const ENV = { AUTOMATCH_ALERT_REPLY_ENABLED: "1", AUTOMATCH_ALERT_REPLY_SECRET: SECRET, RESEND_RECEIVING_API_KEY: RECEIVING_KEY };
const REQUEST = "aaaaaaaaaaaaaaaaaaaaaaaa";
const LISTING = "url:https://1on1realtors.com/property/example-maraval-3bed-1234";
const TO = alertReplyAddress(replyTokenOf(REQUEST, LISTING, SECRET));
const NOW = new Date("2026-12-03T14:00:00.000Z");
const URL_HOOK = "https://bop.1on1realtors.com/api/realty/automatch-alert-reply";

function seeded(): string {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-"));
  new PeriskopeStore(root).recordAutomatchAlertSent([{ requestId: REQUEST, listingKey: LISTING, at: NOW.toISOString(), kind: "sent" }]);
  return root;
}

const envelope = (over: Record<string, unknown> = {}) => ({
  type: "email.received",
  created_at: "2026-12-03T14:05:00.000Z",
  data: {
    created_at: "2026-12-03T14:05:00.000Z",
    from: "Kerry Ann <kerry@1on1.example>",
    to: [TO],
    subject: "Re: 1on1 Auto-Match Alert: 3 bed in Maraval",
    email_id: "em_123",
    message_id: "<msg-1@example.test>",
    ...over,
  },
});

/** A fake Resend Received emails GET. Records each call; the body is the fields Resend returns. */
function fakeReceiving(body: { text?: string; html?: string } | null, status = 200) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    calls.push({ url: String(input), headers });
    if (body == null) return new Response(JSON.stringify({ name: "restricted_api_key", message: "This API key is restricted." }), { status });
    return new Response(JSON.stringify({ object: "email", ...body }), { status: 200 });
  };
  return { fetch, calls };
}

function webhook(payload: unknown, root: string, fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, env = ENV) {
  return handleAlertReplyWebhook(
    new Request(URL_HOOK, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify(payload) }),
    { env, root, now: NOW, fetch: fetch as never },
  );
}

test("inboundMailOf reads the Resend envelope's email id, message id and time, and received_for as a To fallback", () => {
  const mail = inboundMailOf(envelope({ to: undefined, received_for: TO }));
  assert.equal(emailIdOf(envelope()), "em_123");
  assert.equal(mail.emailId, "em_123");
  assert.equal(mail.messageId, "<msg-1@example.test>");
  assert.equal(mail.createdAt, "2026-12-03T14:05:00.000Z");
  assert.equal(mail.to, TO, "received_for is a string, used as To");
  assert.equal(mail.text ?? null, null, "the webhook carries no body");
});

test("a metadata-only webhook plus a free-text body files a pending review, returns 200, and writes no match status", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Need to write owner is only renting for Carnival.\n\nOn Thu, Admin wrote:\n> 1on1 Auto-Match Alert" });
  const r = await webhook(envelope(), root, fake.fetch);
  assert.equal(r.status, 200);
  assert.equal(r.body.recorded, true);
  assert.equal(r.body.unmatched, false);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].url, "https://api.resend.com/emails/receiving/em_123");
  assert.equal(fake.calls[0].headers.Authorization, `Bearer ${RECEIVING_KEY}`);
  assert.equal(fake.calls[0].headers["User-Agent"], RESEND_USER_AGENT);
  const rows = readAlertReplyReviews(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].note, "Need to write owner is only renting for Carnival.");
  assert.equal(rows[0].listingKey, LISTING);
  assert.equal(rows[0].context.listingKey, LISTING);
  assert.equal(rows[0].from, "Kerry Ann <kerry@1on1.example>");
  assert.equal(new PeriskopeStore(root).matchStatuses().length, 0, "no match status is written");
  assert.equal(existsSync(join(root, "match-status.jsonl")), false, "the match-status file is not created");
});

test("the same webhook again is idempotent: recorded false, and no second review", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Need to write owner is only renting for Carnival." });
  await webhook(envelope(), root, fake.fetch);
  const again = await webhook(envelope(), root, fake.fetch);
  assert.equal(again.status, 200);
  assert.equal(again.body.recorded, false);
  assert.equal(readAlertReplyReviews(root).length, 1);
});

test("free text with no canned phrase is filed as success, with no outcome hint", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Need to write owner is only renting for Carnival." });
  const r = await webhook(envelope(), root, fake.fetch);
  assert.equal(r.status, 200);
  const [row] = readAlertReplyReviews(root);
  assert.equal(row.hint, undefined, "no canned outcome, so no hint");
  assert.equal(row.note, "Need to write owner is only renting for Carnival.");
});

test("Not a good fit with free text is filed with the not-a-fit hint", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Not a good fit. Looking for a house and this is a 1 bedroom." });
  const r = await webhook(envelope(), root, fake.fetch);
  assert.equal(r.status, 200);
  const [row] = readAlertReplyReviews(root);
  assert.equal(row.hint?.status, "not-a-fit");
  assert.equal(new PeriskopeStore(root).matchStatuses().length, 0);
});

test("a receiving GET that fails (401 or 503) answers 503 and files nothing, so Resend retries", async () => {
  for (const status of [401, 503]) {
    const root = seeded();
    const fake = fakeReceiving(null, status);
    const r = await webhook(envelope(), root, fake.fetch);
    assert.equal(r.status, 503, `status ${status}`);
    assert.equal(readAlertReplyReviews(root).length, 0);
    assert.equal(existsSync(join(root, ALERT_REPLY_REVIEW_FILE)), false);
    assert.equal(JSON.stringify(r.body).includes(RECEIVING_KEY), false, "the key is never echoed");
  }
});

test("a structured Already in touch reply is filed with that hint and no match status", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Already in touch" });
  const r = await webhook(envelope({ subject: "Already in touch" }), root, fake.fetch);
  assert.equal(r.status, 200);
  const [row] = readAlertReplyReviews(root);
  assert.equal(row.hint?.status, "already-in-touch");
  assert.equal(new PeriskopeStore(root).matchStatuses().length, 0, "no setMatchStatus from a reply");
});

test("a reply whose token matches no sent alert is still filed, marked unmatched, with the request prefix", async () => {
  const root = seeded();
  const strangerTo = `am+${REQUEST}ffffffffffffffff@reply.1on1realtors.com`;
  const fake = fakeReceiving({ text: "Closed, client bought elsewhere." });
  const r = await webhook(envelope({ to: [strangerTo], email_id: "em_stranger" }), root, fake.fetch);
  assert.equal(r.status, 200);
  assert.equal(r.body.unmatched, true);
  const [row] = readAlertReplyReviews(root);
  assert.equal(row.requestId, REQUEST);
  assert.equal(row.listingKey, null);
  assert.equal(row.hint?.status, "closed");
});

test("an empty reply files nothing and answers 200", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "", html: "" });
  const r = await webhook(envelope({ subject: "Re: 1on1 Auto-Match Alert: 3 bed in Maraval" }), root, fake.fetch);
  assert.equal(r.status, 200);
  assert.equal(r.body.recorded, false);
  assert.equal(readAlertReplyReviews(root).length, 0);
});

test("with the flag off the webhook is 404 and never calls Resend", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "Contacted" });
  const r = await webhook(envelope(), root, fake.fetch, { ...ENV, AUTOMATCH_ALERT_REPLY_ENABLED: "0" });
  assert.equal(r.status, 404);
  assert.equal(fake.calls.length, 0);
});

test("a reply that carries its own text (no fetch needed) is filed without calling Resend", async () => {
  const root = seeded();
  const fake = fakeReceiving({ text: "should not be used" });
  const r = await webhook({ from: "kerry@1on1.example", to: TO, subject: "Re: alert", text: "Viewing booked for Thursday" }, root, fake.fetch);
  assert.equal(r.status, 200);
  assert.equal(fake.calls.length, 0);
  assert.equal(readAlertReplyReviews(root)[0].hint?.status, "viewing-booked");
});

test("agentWordsOf keeps the agent's own words and drops the quoted thread; notes scrub phones and cap length", () => {
  assert.equal(agentWordsOf("Viewing booked Thursday\n\nOn Mon, Miles wrote:\n> alert", "Re: x"), "Viewing booked Thursday");
  assert.equal(agentWordsOf("", "Re: 1on1 Auto-Match Alert: 3 bed"), "", "the alert's own subject is not the agent's words");
  assert.equal(agentWordsOf("", "Re: Already in touch"), "Already in touch");
  assert.equal(alertReplyNoteOf("Call 868 555 0101 about it"), "Call [number] about it");
  assert.equal(alertReplyNoteOf("x".repeat(1500))?.length, 1000);
  assert.equal(alertReplyNoteOf("   "), null);
});
