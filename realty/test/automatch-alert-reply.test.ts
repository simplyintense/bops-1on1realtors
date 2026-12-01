import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALERT_REPLY_DNS_REQUIRED,
  ALERT_REPLY_DOMAIN_DEFAULT,
  alertReplyAddress,
  alertReplyDomain,
  alertReplyEnabled,
  parseAlertReply,
  tokenFromAddress,
  tokensFromAddresses,
} from "../flow/automatch-alert-reply.ts";
import { listingKeyFromToken, replyTokenOf, webhookAuthorized } from "../node/automatch-alert-reply.ts";
import { GATE_OPEN_PATHS } from "../../lib/gate.ts";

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
