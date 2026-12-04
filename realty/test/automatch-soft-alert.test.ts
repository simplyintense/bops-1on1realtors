import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ALERT_NAME, TEST_ALERT_TO, parseAlertArgs, type AlertSentRow } from "../flow/automatch-alert.ts";
import {
  SOFT_ALERT_ENABLED_FLAG,
  SOFT_ALERT_MAX_AGE_DAYS,
  SOFT_ALERT_PREVIEW_FLAG,
  SOFT_PREVIEW_MAX,
  buildSoftAutoMatchAlerts,
  isSoftCandidate,
  planSoftDispatch,
  softAlertEnabled,
  softAlertPreview,
  softCandidateMiss,
  softIdempotencyKey,
  softPreviewOf,
  type SoftInput,
  type SoftSentRow,
} from "../flow/automatch-soft-alert.ts";
import { digestRows } from "../flow/admin-digest.ts";
import { syncSoftAlerts, type SoftLoad } from "../node/automatch-alert.ts";
import { RESEND_EMAILS_URL, type SendFetch } from "../node/automatch-alert-resend.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import type { StatusRow } from "../flow/match-status.ts";

/** The softer "potential match, budget not given" email. Invented people and 555 numbers only. */

const NOW = new Date("2026-12-03T20:00:00.000Z");
const FAKE_KEY = "re_test_fake_key_only";

function row(o: { id?: string; listingKey?: string; score?: number; budget?: number | null; area?: string; beds?: number | null; bedsMax?: number | null; listingBeds?: number | null; relation?: "same" | "nearby"; areaGuess?: boolean; postedAt?: string; ourAgent?: boolean; agent?: string | null; listingId?: string } = {}): SoftInput {
  const postedAt = o.postedAt ?? "2026-12-01T15:00:00.000Z";
  return {
    score: o.score ?? 60,
    reason: "Same area (Maraval), 3 beds as asked, no budget, new",
    listingKey: o.listingKey ?? "url:https://1on1realtors.com/property/sample-house",
    ourAgent: o.ourAgent,
    areaRelation: o.relation ?? "same",
    ask: {
      postId: o.id ?? "aaaaaaaaaaaaaaaaaaaaaaaa",
      area: o.area ?? "Maraval",
      ...(o.areaGuess ? { areaGuess: true } : {}),
      beds: o.beds === undefined ? 3 : o.beds,
      ...(o.bedsMax != null ? { bedsMax: o.bedsMax } : {}),
      budget: o.budget === undefined ? null : o.budget,
      currency: "TTD",
      type: "house",
      listingType: "sale",
      lastSeenAt: postedAt,
      postedAt,
      senderName: "Alex Tester",
      firm: "Example Realty Co",
      senderPhone: "+18685550100",
      originalText: "Looking for a 3 bedroom house in Maraval to buy. Budget is open.",
    },
    listing: {
      title: "Sample House, Maraval",
      url: "https://1on1realtors.com/property/sample-house",
      price: 2_500_000,
      currency: "TTD",
      ttdEquiv: null,
      agentId: 7,
      agentName: "Dana Holder",
      area: "Maraval",
      beds: o.listingBeds === undefined ? 3 : o.listingBeds,
      type: "house",
      ...(o.listingId ? { id: o.listingId } : {}),
    },
    agentEmail: o.agent === undefined ? "dana@1on1.example" : o.agent,
  };
}

const OPTS = { statuses: [] as StatusRow[], baseUrl: "https://bop.example", now: NOW, fromName: ALERT_NAME, fromEmail: "alerts@1on1realtors.com", cc: ["admin@1on1realtors.com"], bcc: ["miles@simplyintense.com"] };

test("flags are off unless explicitly 1 or true", () => {
  assert.equal(softAlertEnabled({}), false);
  assert.equal(softAlertPreview({}), false);
  assert.equal(softAlertEnabled({ [SOFT_ALERT_ENABLED_FLAG]: "1" }), true);
  assert.equal(softAlertPreview({ [SOFT_ALERT_PREVIEW_FLAG]: "true" }), true);
  assert.equal(softAlertEnabled({ [SOFT_ALERT_ENABLED_FLAG]: "yes" }), false);
});

test("candidate: no budget, fair, same area, beds fit, recent", () => {
  assert.equal(softCandidateMiss(row(), NOW), null);
  assert.equal(isSoftCandidate(row({ beds: null }), NOW), true, "no beds asked: nothing to fit");
  assert.equal(isSoftCandidate(row({ beds: 2, bedsMax: 3, listingBeds: 3 }), NOW), true, "inside the asked range");
});

test("a FAIR pair with an unconfirmed size is not a softer-email candidate (only a STRONG one may be emailed as a match); a fair pair with a known size is", () => {
  const unknown = { ...row({ score: 60 }), sizeUnknown: { points: 5, text: "Size unconfirmed: floor area not listed, scored lower" } };
  assert.equal(softCandidateMiss(unknown, NOW), "size unconfirmed, fair only");
  assert.equal(isSoftCandidate(unknown, NOW), false);
  assert.equal(softCandidateMiss(row({ score: 60 }), NOW), null, "a known fair size stays a candidate");
});

test("candidate: each rule that rules a pair out", () => {
  assert.equal(softCandidateMiss(row({ budget: 3_000_000 }), NOW), "has a budget");
  assert.equal(softCandidateMiss(row({ score: 80 }), NOW), "already strong");
  assert.equal(softCandidateMiss(row({ score: 40 }), NOW), "below fair");
  assert.equal(softCandidateMiss(row({ relation: "nearby" }), NOW), "not the same area");
  assert.equal(softCandidateMiss(row({ areaGuess: true }), NOW), "area is a guess");
  assert.equal(softCandidateMiss(row({ area: "North West" }), NOW), "a region, not a place");
  assert.equal(softCandidateMiss(row({ listingBeds: null }), NOW), "listing beds unknown");
  assert.equal(softCandidateMiss(row({ listingBeds: 2 }), NOW), "beds do not fit");
  assert.equal(softCandidateMiss(row({ listingBeds: 4 }), NOW), "beds do not fit", "one more is not a fit here");
  assert.equal(softCandidateMiss(row({ ourAgent: true }), NOW), "a 1on1 agent's own ask");
  const noId = row();
  noId.ask.postId = null;
  assert.equal(softCandidateMiss(noId, NOW), "no request id");
});

test("candidate: a pair held by the square footage gate is never a candidate", () => {
  const held: SoftInput = { ...row(), sizeHold: { kind: "flex", text: "18,000 sq ft is 10% under the 20,000 sq ft or more asked: confirm the client can go smaller before sending" } };
  assert.equal(softCandidateMiss(held, NOW), "held for the square footage check");
  assert.equal(buildSoftAutoMatchAlerts([held], OPTS).alerts.length, 0);
  assert.equal(buildSoftAutoMatchAlerts([row(), { ...held, ask: { ...held.ask, postId: "bbbbbbbbbbbbbbbbbbbbbbbb" }, listingKey: "url:https://1on1realtors.com/property/other" }], OPTS).alerts.length, 1, "the held one is dropped, the other stays");
});

test("candidate: the age cap is 60 calendar days in AST", () => {
  const dayMs = 86_400_000;
  const at = (days: number) => new Date(NOW.getTime() - days * dayMs).toISOString();
  assert.equal(softCandidateMiss(row({ postedAt: at(SOFT_ALERT_MAX_AGE_DAYS) }), NOW), null);
  assert.match(softCandidateMiss(row({ postedAt: at(SOFT_ALERT_MAX_AGE_DAYS + 1) }), NOW) ?? "", /older than 60 days/);
});

test("the strong digest is unchanged: a fair no-budget row never joins it", () => {
  assert.equal(digestRows([row()], []).length, 0);
  assert.equal(digestRows([row({ score: 80, budget: 2_000_000 })], []).length, 1);
});

test("the softer email: subject, opening and fit say the price was not compared, with no internal names", () => {
  const { alerts } = buildSoftAutoMatchAlerts([row()], OPTS);
  assert.equal(alerts.length, 1);
  const a = alerts[0];
  assert.equal(a.soft, true);
  assert.equal(a.to, "dana@1on1.example");
  assert.deepEqual(a.cc, ["admin@1on1realtors.com"]);
  assert.deepEqual(a.bcc, ["miles@simplyintense.com"]);
  assert.match(a.subject, /^1on1 Auto-Match Alert \(potential match, budget not given\): /);
  assert.match(a.text, /this property that you are holding could be a match\. The request doesn't give a budget, so the price hasn't been compared\./);
  assert.match(a.text, /This could be a fit: it's in Maraval, the area they asked for; it has the 3 bedrooms they asked for\. No budget was given, so check the price with them\./);
  assert.doesNotMatch(a.text, /strong/i);
  const all = `${a.subject}\n${a.text}\n${a.html}`;
  for (const word of [/\bCC\b/, /\bBCC\b/, /Periskope/i, /\bBops\b/i, /\bgroups?\b/i, /\bMiles\b/]) assert.doesNotMatch(all, word);
});

test("the ordinary strong alert is unchanged by the soft option", () => {
  const strong = buildSoftAutoMatchAlerts([row({ score: 90, budget: 3_000_000 })], OPTS);
  assert.equal(strong.alerts.length, 0, "a strong pair is not a softer candidate");
});

test("reposts of one demand fold to one softer email and the siblings are reported", () => {
  const a = row({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", postedAt: "2026-12-01T15:00:00.000Z" });
  const b = row({ id: "bbbbbbbbbbbbbbbbbbbbbbbb", postedAt: "2026-12-02T15:00:00.000Z" });
  const built = buildSoftAutoMatchAlerts([a, b], OPTS);
  assert.equal(built.alerts.length, 1);
  assert.equal(built.siblings.length, 1);
});

test("an actioned pair gets no softer email", () => {
  const status = { requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey: "url:https://1on1realtors.com/property/sample-house", outcome: "hide", at: NOW.toISOString() } as unknown as StatusRow;
  assert.equal(buildSoftAutoMatchAlerts([row()], { ...OPTS, statuses: [status] }).alerts.length, 0);
});

test("an allowlist limits who is emailed", () => {
  assert.equal(buildSoftAutoMatchAlerts([row()], { ...OPTS, allowlist: ["someone@else.example"] }).alerts.length, 0);
  assert.equal(buildSoftAutoMatchAlerts([row()], { ...OPTS, allowlist: ["dana@1on1.example"] }).alerts.length, 1);
});

test("dispatch: live sends once; a record of sent or suppressed holds it back; a preview does not", () => {
  const { alerts } = buildSoftAutoMatchAlerts([row()], OPTS);
  const key = { requestId: alerts[0].requestId, listingKey: alerts[0].listingKey, at: NOW.toISOString() };
  const live = { live: true, preview: false };
  assert.equal(planSoftDispatch(alerts, [], [], live).send.length, 1);
  assert.equal(planSoftDispatch(alerts, [{ ...key, kind: "sent" }], [], live).skip.length, 1);
  assert.equal(planSoftDispatch(alerts, [{ ...key, kind: "suppressed" }], [], live).send.length, 0);
  assert.equal(planSoftDispatch(alerts, [{ ...key, kind: "preview" }], [], live).send.length, 1, "a preview is not a send");
  assert.equal(planSoftDispatch(alerts, [], [], { live: false, preview: false }).send.length, 0, "both off: nothing is planned");
});

test("dispatch: a pair already emailed as strong is not emailed softly too", () => {
  const { alerts } = buildSoftAutoMatchAlerts([row()], OPTS);
  const strongSent: AlertSentRow[] = [{ requestId: alerts[0].requestId, listingKey: alerts[0].listingKey, at: NOW.toISOString(), kind: "sent" }];
  const plan = planSoftDispatch(alerts, [], strongSent, { live: true, preview: false });
  assert.equal(plan.send.length, 0);
  assert.equal(plan.alreadyStrong.length, 1);
  const baseline: AlertSentRow[] = [{ ...strongSent[0], kind: "suppressed" }];
  assert.equal(planSoftDispatch(alerts, [], baseline, { live: true, preview: false }).send.length, 1, "a baseline-suppressed strong alert never emailed the agent");
});

test("dispatch: a softer record under the listing's url still handles the pair once its key is title:, by listing id", () => {
  const live = { live: true, preview: false };
  const { alerts } = buildSoftAutoMatchAlerts([row({ listingId: "1179", listingKey: "title:Sample House, Maraval|Our agency" })], OPTS);
  assert.equal(alerts[0].listingId, "1179");
  const sentUnderUrl: SoftSentRow[] = [{ requestId: alerts[0].requestId, listingKey: "url:https://1on1realtors.com/property/sample-house", listingId: "1179", at: NOW.toISOString(), kind: "sent" }];
  assert.equal(planSoftDispatch(alerts, sentUnderUrl, [], live).send.length, 0, "the same listing and request: not emailed again");
  assert.equal(planSoftDispatch(alerts, sentUnderUrl, [], live).skip.length, 1);
  const otherListing = buildSoftAutoMatchAlerts([row({ listingId: "2222", listingKey: "title:Sample House, Maraval|Our agency" })], OPTS).alerts;
  assert.equal(planSoftDispatch(otherListing, sentUnderUrl, [], live).send.length, 1, "another listing id is a new pair");
  const noIdRecord: SoftSentRow[] = [{ requestId: alerts[0].requestId, listingKey: "url:https://1on1realtors.com/property/sample-house", at: NOW.toISOString(), kind: "sent" }];
  assert.equal(planSoftDispatch(alerts, noIdRecord, [], live).send.length, 1, "a record with no listing id matches by its key only, as before");
});

test("dispatch: a pair already emailed as strong under its url key is not emailed softly under its title key (same listing id)", () => {
  const { alerts } = buildSoftAutoMatchAlerts([row({ listingId: "1179", listingKey: "title:Sample House, Maraval|Our agency" })], OPTS);
  const strongSent: AlertSentRow[] = [{ requestId: alerts[0].requestId, listingKey: "url:https://1on1realtors.com/property/sample-house", listingId: "1179", at: NOW.toISOString(), kind: "sent" }];
  const plan = planSoftDispatch(alerts, [], strongSent, { live: true, preview: false });
  assert.equal(plan.send.length, 0);
  assert.equal(plan.alreadyStrong.length, 1);
});

test("dispatch: preview picks only what has no record, capped, and wins over live", () => {
  const rows = Array.from({ length: SOFT_PREVIEW_MAX + 3 }, (_, i) => row({ id: `${String(i).padStart(2, "0")}aaaaaaaaaaaaaaaaaaaaaa`, listingKey: `url:https://1on1realtors.com/property/h${i}` }));
  const { alerts } = buildSoftAutoMatchAlerts(rows, OPTS);
  assert.equal(alerts.length, rows.length);
  const plan = planSoftDispatch(alerts, [], [], { live: false, preview: true });
  assert.equal(plan.preview.length, SOFT_PREVIEW_MAX);
  assert.equal(plan.send.length, 0);
  const done: SoftSentRow[] = plan.preview.map((a) => ({ requestId: a.requestId, listingKey: a.listingKey, at: NOW.toISOString(), kind: "preview" }));
  const next = planSoftDispatch(alerts, done, [], { live: false, preview: true });
  assert.equal(next.preview.length, 3, "each is previewed once; the next run takes the rest");
});

test("the preview copy goes to the preview address only, with no CC or BCC, and says it was not sent to the agent", () => {
  const { alerts } = buildSoftAutoMatchAlerts([row()], OPTS);
  const p = softPreviewOf(alerts[0], TEST_ALERT_TO);
  assert.equal(p.to, "miles@simplyintense.com");
  assert.deepEqual(p.cc, []);
  assert.deepEqual(p.bcc, []);
  assert.match(p.subject, /^\[PREVIEW\] /);
  assert.match(p.text, /^Preview only\. This would go to Dana Holder, the agent who holds the listing\. It has not been sent to them\./);
  assert.match(p.html, /Preview only/);
});

test("the softer email has its own idempotency key", () => {
  assert.match(softIdempotencyKey("r1", "url:https://x.example/p"), /^automatch-soft-alert:r1:/);
  assert.notEqual(softIdempotencyKey("r1", "k"), `automatch-alert:r1:k`);
});

test("--soft is parsed, and off by default", () => {
  assert.equal(parseAlertArgs([]).soft, false);
  assert.equal(parseAlertArgs(["--soft", "--counts"]).soft, true);
});

/* ---- the node side: a temp store and a mocked mail API; nothing leaves the machine ---- */

function loadOf(env: { live: boolean; preview: boolean }, store: PeriskopeStore, rows: SoftInput[]): SoftLoad {
  const built = buildSoftAutoMatchAlerts(rows, OPTS);
  return {
    alerts: built.alerts,
    plan: planSoftDispatch(built.alerts, store.softAlertSentRows(), store.automatchAlertSentRows(), env),
    siblings: built.siblings.map((r) => ({ ...r, at: NOW.toISOString(), kind: "suppressed" as const })),
    ...env,
  };
}

function mail(): { fetch: SendFetch; sent: { to: string[]; cc?: string[]; bcc?: string[]; subject: string; key: string }[] } {
  const sent: { to: string[]; cc?: string[]; bcc?: string[]; subject: string; key: string }[] = [];
  const fetch: SendFetch = async (url, init = {}) => {
    assert.equal(String(url), RESEND_EMAILS_URL);
    const body = JSON.parse(String(init.body));
    const headers = init.headers as Record<string, string>;
    sent.push({ to: body.to, cc: body.cc, bcc: body.bcc, subject: body.subject, key: headers["Idempotency-Key"] ?? headers["idempotency-key"] });
    return new Response(JSON.stringify({ id: `id-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const ENV = { RESEND_API_KEY: FAKE_KEY };

test("sync with both switches off sends nothing and writes nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "soft-"));
  const store = new PeriskopeStore(root);
  const m = mail();
  const r = await syncSoftAlerts(loadOf({ live: false, preview: false }, store, [row()]), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(m.sent.length, 0);
  assert.equal(r.sent + r.previewed, 0);
  assert.deepEqual(store.softAlertSentRows(), []);
});

test("sync live: one softer email to the agent with CC and BCC, recorded sent, and not sent twice", async () => {
  const root = mkdtempSync(join(tmpdir(), "soft-"));
  const store = new PeriskopeStore(root);
  const m = mail();
  const first = await syncSoftAlerts(loadOf({ live: true, preview: false }, store, [row()]), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(first.sent, 1);
  assert.deepEqual(m.sent[0].to, ["dana@1on1.example"]);
  assert.deepEqual(m.sent[0].cc, ["admin@1on1realtors.com"]);
  assert.deepEqual(m.sent[0].bcc, ["miles@simplyintense.com"]);
  assert.match(m.sent[0].subject, /budget not given/);
  assert.match(m.sent[0].key, /^automatch-soft-alert:/);
  assert.equal(store.softAlertSentRows()[0].kind, "sent");
  assert.deepEqual(store.automatchAlertSentRows(), [], "the strong alerts' record is untouched");
  const second = await syncSoftAlerts(loadOf({ live: true, preview: false }, store, [row()]), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(second.sent, 0);
  assert.equal(m.sent.length, 1);
});

test("sync live: a failed send is not recorded and is tried again", async () => {
  const root = mkdtempSync(join(tmpdir(), "soft-"));
  const store = new PeriskopeStore(root);
  const bad: SendFetch = async () => new Response(JSON.stringify({ message: "no" }), { status: 422, headers: { "content-type": "application/json" } });
  const r = await syncSoftAlerts(loadOf({ live: true, preview: false }, store, [row()]), { env: ENV, now: NOW, store, fetch: bad, gapMs: 0, sleep: async () => {} });
  assert.equal(r.failed, 1);
  assert.deepEqual(store.softAlertSentRows(), []);
});

test("sync preview: goes to the preview address only, is capped, records previews, and a later live run still emails the agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "soft-"));
  const store = new PeriskopeStore(root);
  const rows = Array.from({ length: SOFT_PREVIEW_MAX + 2 }, (_, i) => row({ id: `${String(i).padStart(2, "0")}aaaaaaaaaaaaaaaaaaaaaa`, listingKey: `url:https://1on1realtors.com/property/h${i}` }));
  const m = mail();
  const r = await syncSoftAlerts(loadOf({ live: false, preview: true }, store, rows), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(r.previewed, SOFT_PREVIEW_MAX);
  assert.equal(m.sent.length, SOFT_PREVIEW_MAX);
  for (const s of m.sent) {
    assert.deepEqual(s.to, ["miles@simplyintense.com"]);
    assert.ok(!s.cc?.length && !s.bcc?.length, "no CC and no BCC on a preview");
    assert.match(s.subject, /^\[PREVIEW\] /);
    assert.match(s.key, /:preview$/);
  }
  assert.ok(store.softAlertSentRows().every((x) => x.kind === "preview"));
  const live = await syncSoftAlerts(loadOf({ live: true, preview: false }, store, rows), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(live.sent, rows.length, "previews do not count as sent");
  assert.ok(store.softAlertSentRows().every((x) => x.kind === "sent"));
});

test("sync live records folded reposts as suppressed and never emails them", async () => {
  const root = mkdtempSync(join(tmpdir(), "soft-"));
  const store = new PeriskopeStore(root);
  const rows = [row({ id: "aaaaaaaaaaaaaaaaaaaaaaaa" }), row({ id: "bbbbbbbbbbbbbbbbbbbbbbbb", postedAt: "2026-12-02T15:00:00.000Z" })];
  const m = mail();
  await syncSoftAlerts(loadOf({ live: true, preview: false }, store, rows), { env: ENV, now: NOW, store, fetch: m.fetch, gapMs: 0 });
  assert.equal(m.sent.length, 1);
  assert.deepEqual(store.softAlertSentRows().map((x) => x.kind).sort(), ["sent", "suppressed"]);
});

test("the source names no internal names in the agent-facing copy", () => {
  const src = readFileSync(new URL("../flow/automatch-alert.ts", import.meta.url), "utf8");
  const start = src.indexOf("export const SOFT_SUBJECT_TAG");
  const block = src.slice(start, src.indexOf("/** The sender's display name", start));
  for (const word of [/\bCC\b/, /\bBCC\b/, /Periskope/i, /\bBops\b/i, /\bgroups?\b/i, /Miles/]) assert.doesNotMatch(block, word);
});
