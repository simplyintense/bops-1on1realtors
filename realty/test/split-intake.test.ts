import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { childMessageId } from "../flow/split-requests.ts";
import { decide, interpret, parseMessage, phoneOf, postRecordOf, reparsePost, type GroupConsent } from "../flow/periskope.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun, type AutomatchRow } from "../node/automatch.ts";
import { syncAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { handleWebhook, ingestEvent, optOutSender, setConsent } from "../node/periskope-intake.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";
import { readWebhookStatus } from "../node/webhook-status.ts";
import { syncFromJsonl, withSearchStore, type SearchRow } from "../node/search-store.ts";

/*
 * A WhatsApp post that holds several clients' requests is split into one stored request per part (flow/split-requests.ts, decide()).
 * Invented people, groups, areas that are in the gazetteer, listings and 555 numbers only. The Auto-Match run uses a fake CRM seam and a
 * faked send transport; no network.
 */

const NOW = new Date("2026-12-07T12:00:00.000Z");
const KEY = "split-intake-test-key";
const GROUP = "Test Group Split";
const GROUP_B = "Test Group Split B";
const CHAT = "120363000000000111@g.us";
const CHAT_B = "120363000000000222@g.us";
const SENDER = "18685550301@c.us";
const SENDER_PHONE = "+18685550301";
const PARENT = "false_120363000000000111@g.us_SPLITA01";
const PARENT_B = "false_120363000000000222@g.us_SPLITB01";
const CHILD_1 = childMessageId(PARENT, 1);
const CHILD_2 = childMessageId(PARENT, 2);
const SENT_AT = "2026-12-07T11:00:00.000Z";

const DANA = "dana@1on1.example"; // agent 7
const ELI = "eli@1on1.example"; // agent 8
const OWNER = "owner@1on1.example";
const GATE = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example", BOPS_OWNER_EMAILS: OWNER };
const SENDING = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", RESEND_API_KEY: "re_test_fake_key_only" };
const ENV = { PERISKOPE_SIGNING_KEY: KEY, PERISKOPE_ALLOWED_GROUPS: `${GROUP}|${GROUP_B}` };

// Two requests under one heading each: each part reads as its own buyer request with an area and a type or budget.
const FIRM_LINE = "Fernleaf Realty";
const PART_1 = "Wanted – Petit Valley\n3 bed house, budget TT$4.5M";
const PART_2 = "Wanted – Westmoorings\n2 bed apartment for rent, up to TT$9,000";
const TWO_REQUESTS = `${FIRM_LINE}\n\n${PART_1}\n\n${PART_2}`;

const sign = (raw: string) => createHmac("sha256", KEY).update(raw).digest("hex");

function payload(messageId: string, body: string, chat: { id: string; name: string } = { id: CHAT, name: GROUP }, over: Record<string, unknown> = {}) {
  return {
    event_type: "message.created",
    org_id: "org-1",
    data: {
      message_id: messageId,
      chat_id: chat.id,
      chat_name: chat.name,
      sender_phone: SENDER,
      contact_name: "Tara Test",
      body,
      from_me: false,
      message_type: "chat",
      has_media: false,
      media: null,
      timestamp: SENT_AT,
      ...over,
    },
  };
}

const okConsent = (chatId: string, groupName: string): GroupConsent => ({
  chatId,
  groupName,
  noticePostedAt: "2026-12-01T12:00:00.000Z",
  adminOkBy: "Office admin",
  adminOkAt: "2026-12-02T12:00:00.000Z",
  active: true,
});

/** A fresh store root with both test groups accepted, and a fetch that must never be called. */
async function world(extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "split-intake-"));
  const opts = {
    root,
    env: { ...ENV, ...extraEnv },
    now: () => NOW,
    crm: null,
    ours: null,
    market: null,
    alertSync: "skip" as const,
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
  };
  await setConsent({ ...okConsent(CHAT, GROUP), chatId: CHAT }, opts);
  await setConsent({ ...okConsent(CHAT_B, GROUP_B), chatId: CHAT_B }, opts);
  return { root, opts, store: () => new PeriskopeStore(root) };
}

const counts = (s: PeriskopeStore) => ({
  posts: s.posts().length,
  demand: s.demand().length,
  supply: s.supply().length,
  live: s.live().length,
  seen: s.seenRows().length,
  alerts: s.alerts().length,
  market: s.market().length,
});

/* ---------------- a. one payload, two requests ---------------- */

test("a. a post with two request headings is stored as two requests, each with its own text, and the parent is not stored", async () => {
  const w = await world();
  const reply = await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.result, "split into 2 requests");
  assert.equal(reply.body.requests, 2);
  assert.equal(reply.body.added, 2);

  const s = w.store();
  assert.deepEqual(s.posts().map((p) => p.messageId).sort(), [CHILD_1, CHILD_2].sort());
  assert.equal(s.post(PARENT), null, "no post for the parent");
  assert.equal(s.demand().length, 2, "two demand rows");
  assert.equal(s.live().length, 2, "two live rows");

  const seen = new Map(s.seenRows().map((r) => [r.id, r]));
  assert.equal(seen.get(CHILD_1)?.kind, "buyer_request");
  assert.equal(seen.get(CHILD_2)?.kind, "buyer_request");
  assert.equal(seen.get(PARENT)?.kind, "other", "the parent is marked seen as other");
  assert.equal(seen.size, 3);

  const c1 = s.post(CHILD_1);
  const c2 = s.post(CHILD_2);
  assert.ok(c1 && c2);
  assert.equal(c1.originalText, PART_1, "child 1 holds only its own part");
  assert.equal(c2.originalText, PART_2, "child 2 holds only its own part");
  for (const c of [c1, c2]) {
    assert.equal(c.senderPhone, SENDER_PHONE);
    assert.equal(c.senderName, "Tara Test");
    assert.equal(c.chatId, CHAT);
    assert.equal(c.sentAt, SENT_AT);
    assert.equal(c.firm, FIRM_LINE, "the firm falls back to the parent's");
  }
  assert.deepEqual(c1.splitOf, { index: 1, count: 2 });
  assert.deepEqual(c2.splitOf, { index: 2, count: 2 });
  assert.equal(c1.area, "Petit Valley");
  assert.equal(c2.area, "Westmoorings");
});

/* ---------------- b. a repeat adds nothing ---------------- */

test("b. the same payload again (a signed webhook, then ingestEvent) adds nothing and keeps each child's request id", async () => {
  const w = await world();
  await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  const before = counts(w.store());
  const idsBefore = w.store().live().map((r) => r.requestId).sort();
  assert.equal(before.posts, 2);

  const raw = JSON.stringify(payload(PARENT, TWO_REQUESTS));
  const second = await handleWebhook(Buffer.from(raw), sign(raw), w.opts);
  assert.equal(second.status, 200);
  assert.equal(counts(w.store()).posts, before.posts, "the webhook repeat adds no post");
  assert.deepEqual(counts(w.store()), before);

  const third = await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  assert.equal(third.body.result, "split into 2 requests", "a re-delivered split is handled again, not ignored");
  assert.deepEqual(counts(w.store()), before, "the third ingest adds nothing either");
  assert.deepEqual(w.store().live().map((r) => r.requestId).sort(), idsBefore, "each child's request id is unchanged");
  assert.equal(w.store().post(CHILD_1)?.messageId, CHILD_1);
  assert.equal(w.store().post(CHILD_2)?.messageId, CHILD_2);
});

/* ---------------- c. a stored parent is never split ---------------- */

test("c. a legacy store that already holds the parent as one post and a seen row: the same payload creates no children and changes nothing", async () => {
  const w = await world();
  const parsed = parseMessage(payload(PARENT, TWO_REQUESTS).data);
  assert.ok(parsed);
  const phone = phoneOf(SENDER);
  assert.equal(phone, SENDER_PHONE);
  const legacy = postRecordOf({ message: parsed, phone, interpretation: interpret(TWO_REQUESTS), sentAt: SENT_AT });
  const s = w.store();
  s.upsertPost(legacy);
  s.markSeen({ id: PARENT, senderPhone: SENDER_PHONE, kind: "buyer_request", at: SENT_AT });
  const before = counts(s);
  const beforeFiles = JSON.stringify([s.posts(), s.seenRows(), s.demand(), s.live()]);

  const reply = await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  assert.equal(reply.body.result, "ignored: already seen");
  assert.deepEqual(counts(w.store()), before, "no children, no rows added");
  assert.deepEqual(w.store().posts().map((p) => p.messageId), [PARENT]);
  assert.equal(JSON.stringify([w.store().posts(), w.store().seenRows(), w.store().demand(), w.store().live()]), beforeFiles, "the stored records are byte-for-byte unchanged");
});

/* ---------------- d. one request with several areas stays one post ---------------- */

const ONE_REQUEST = [
  "Client looking for a 3 bed house in Maraval or St. Ann's, budget TT$3.5M",
  "",
  "Preferred locations:",
  "• Maraval",
  "• St. Ann's",
  "• Cascade",
  "",
  "Requirements:",
  "1. Garage",
  "2. Quiet street",
  "3. Near schools",
].join("\n");

test("d. one request that names several areas, with a bullet list and a numbered requirements list, is one post with the parent's id", async () => {
  const w = await world();
  const reply = await ingestEvent(payload(PARENT, ONE_REQUEST), w.opts);
  assert.match(String(reply.body.result), /^buyer request/, `handled as one request, got ${JSON.stringify(reply.body)}`);
  const s = w.store();
  assert.deepEqual(s.posts().map((p) => p.messageId), [PARENT]);
  assert.equal(s.post(PARENT)?.splitOf, undefined);
  assert.equal(s.post(PARENT)?.originalText, ONE_REQUEST, "the whole text is kept on the one post");
  assert.equal(s.live().length, 1);
  assert.equal(s.seenRows().find((r) => r.id === PARENT)?.kind, "buyer_request");
});

/* ---------------- e. a refused group or sender stores nothing ---------------- */

test("e. a multi-request post from a group that is not allowed stores nothing and creates no children", async () => {
  const w = await world();
  const before = counts(w.store());
  const reply = await ingestEvent(payload(PARENT, TWO_REQUESTS, { id: "120363000000000999@g.us", name: "Some Other Group" }), w.opts);
  assert.equal(reply.body.result, "dropped: not allowlisted");
  assert.deepEqual(counts(w.store()), before, "nothing stored, not even the parent");
  assert.equal(w.store().posts().length, 0);
  assert.equal(w.store().seenRows().some((r) => r.id === PARENT || r.id === CHILD_1 || r.id === CHILD_2), false);
});

test("e. a multi-request post from an opted-out sender stores nothing and creates no children", async () => {
  const w = await world();
  await optOutSender(SENDER_PHONE, w.opts);
  const reply = await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  assert.equal(reply.body.result, "ignored: sender opted out");
  const s = w.store();
  assert.equal(s.posts().length, 0);
  assert.equal(s.seenRows().some((r) => r.id === CHILD_1 || r.id === CHILD_2 || r.id === PARENT), false);
  assert.equal(s.live().length, 0);
});

/* ---------------- f. webhook accounting ---------------- */

test("f. a split delivery is recorded as added, and a repeat as duplicate", async () => {
  const w = await world();
  const raw = JSON.stringify(payload(PARENT, TWO_REQUESTS));
  await handleWebhook(Buffer.from(raw), sign(raw), w.opts);
  const first = readWebhookStatus(w.root);
  assert.equal(first.lastOutcome, "added");
  assert.equal(first.acceptedCount, 1);
  assert.equal(first.lastGroupName, GROUP);

  await handleWebhook(Buffer.from(raw), sign(raw), w.opts);
  const second = readWebhookStatus(w.root);
  assert.equal(second.lastOutcome, "duplicate");
  assert.equal(second.acceptedCount, 2);
});

/* ---------------- g. Auto-Match end to end ---------------- */

const AREAS = new MemoryAreaResolver([
  { name: "Petit Valley", region: "North West" as const, neighbours: [] as string[] },
  { name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] },
]);
const AGENTS: SeamAgent[] = [
  { id: 7, name: "Dana Holder", email: DANA, phone: null },
  { id: 8, name: "Eli Holder", email: ELI, phone: null },
];
const HOUSE_URL = "https://1on1realtors.com/property/split-house";
const FLAT_URL = "https://1on1realtors.com/property/split-flat";
const LISTINGS: Listing[] = [
  { id: "house", title: "House, Petit Valley", listingType: "sale", area: "Petit Valley", price: 4_500_000, currency: "TTD", beds: 3, baths: 2, agentId: 7, status: "active", url: HOUSE_URL, propertyKind: "residential_sale" },
  { id: "flat", title: "Flat, Westmoorings", listingType: "rent", area: "Westmoorings", price: 9_000, currency: "TTD", beds: 2, baths: 1, agentId: 8, status: "active", url: FLAT_URL, propertyKind: "rental" },
];
const SEAM: CrmSeam = {
  connected: true,
  async listings() {
    return { status: "ok", listings: LISTINGS };
  },
  async agents() {
    return AGENTS;
  },
};

function recordingFetch(): { fetch: SendFetch; sent: { to: string[]; subject: string; body: string }[] } {
  const sent: { to: string[]; subject: string; body: string }[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    const json = JSON.parse(String(init.body ?? "{}")) as { to?: string[]; subject?: string; text?: string };
    sent.push({ to: json.to ?? [], subject: json.subject ?? "", body: json.text ?? "" });
    return new Response(JSON.stringify({ id: `test-send-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

test("g. auto-match: each child matches its own listing, the parent has no row, each alert goes out once, and a second sync sends nothing", async () => {
  const w = await world();
  await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  // A baseline row for an unrelated request, so the first live sync sends new matches rather than baselining them.
  w.store().recordAutomatchAlertSent([{ requestId: requestIdOf("split-baseline-message"), listingKey: "url:https://1on1realtors.com/property/old", at: NOW.toISOString(), kind: "suppressed" }]);

  const { result } = await automatchRun({ env: GATE, root: w.root, seam: SEAM, areas: AREAS, now: NOW });
  const pairs: AutomatchRow[] = result.pairs;
  const for1 = pairs.filter((p) => p.ask.postId === requestIdOf(CHILD_1));
  const for2 = pairs.filter((p) => p.ask.postId === requestIdOf(CHILD_2));
  assert.ok(for1.length > 0, "child 1 is on the page");
  assert.ok(for2.length > 0, "child 2 is on the page");
  assert.ok(for1.every((p) => p.listing.url === HOUSE_URL), "child 1 matches only its own listing");
  assert.ok(for2.every((p) => p.listing.url === FLAT_URL), "child 2 matches only its own listing");
  assert.equal(pairs.some((p) => p.ask.postId === requestIdOf(PARENT)), false, "the parent has no row");

  const { fetch, sent } = recordingFetch();
  await syncAutoMatchAlerts({ env: SENDING, root: w.root, seam: SEAM, areas: AREAS, now: NOW, fetch });
  assert.equal(sent.length, 2, "one alert per child");
  assert.deepEqual(sent.map((s) => s.to[0]).sort(), [DANA, ELI].sort());
  assert.ok(sent.some((s) => s.body.includes(HOUSE_URL)) && sent.some((s) => s.body.includes(FLAT_URL)));

  const sentLog = w.store().automatchAlertSentRows().filter((r) => r.kind === "sent");
  assert.deepEqual(sentLog.map((r) => r.requestId).sort(), [requestIdOf(CHILD_1), requestIdOf(CHILD_2)].sort(), "the sent log is keyed by the children's request ids");

  await syncAutoMatchAlerts({ env: SENDING, root: w.root, seam: SEAM, areas: AREAS, now: NOW, fetch });
  assert.equal(sent.length, 2, "a second sync sends nothing");
});

/* ---------------- h. the search store folds a cross-group repost, child by child ---------------- */

test("h. the same multi-request post reposted in another group folds child by child: two demand records, not four", async () => {
  const w = await world();
  await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  await ingestEvent(payload(PARENT_B, TWO_REQUESTS, { id: CHAT_B, name: GROUP_B }), w.opts);
  assert.equal(w.store().demand().length, 4, "the intake stores four child requests across two groups");

  syncFromJsonl(w.root);
  const rows: SearchRow[] = withSearchStore(w.root, (s) => s.search({ kind: "demand", limit: 500 })).rows;
  assert.equal(rows.length, 2, "two demand records after the search store folds the reposts");
  const areas = rows.map((r) => r.area).sort();
  assert.deepEqual(areas, ["Petit Valley", "Westmoorings"]);
  for (const r of rows) assert.deepEqual([...r.groups].sort(), [GROUP, GROUP_B].sort(), "each record names both groups");
});

/* ---------------- i. decide() ---------------- */

test("j. reparsePost of a child whose text names no firm keeps its splitOf and the parent's firm", async () => {
  const w = await world();
  await ingestEvent(payload(PARENT, TWO_REQUESTS), w.opts);
  const child = w.store().post(CHILD_1);
  assert.ok(child);
  assert.equal(child.firm, FIRM_LINE, "stored child carries the parent's firm");
  assert.equal(interpret(child.originalText ?? "", []).firm, null, "the child's own text names no firm");

  const again = reparsePost(child);
  assert.deepEqual(again.splitOf, { index: 1, count: 2 });
  assert.equal(again.firm, FIRM_LINE, "the reparse keeps the stored firm");
  assert.equal(again.messageId, CHILD_1);
  assert.equal(again.originalText, PART_1);
});

test("i. decide() returns split_requests whose parts are the child ids, and parts stay seen when the parent and first child are seen", () => {
  const input = (over: Partial<Parameters<typeof decide>[0]> = {}) => ({
    payload: payload(PARENT, TWO_REQUESTS),
    at: NOW,
    env: ENV,
    optedOut: [],
    consentOf: (chatId: string) => (chatId === CHAT ? okConsent(CHAT, GROUP) : null),
    seen: () => false,
    stored: () => false,
    ...over,
  });

  const d = decide(input());
  assert.equal(d.action, "split_requests");
  if (d.action !== "split_requests") return;
  assert.equal(d.messageId, PARENT);
  assert.equal(d.parentSeen, false);
  assert.equal(d.sentAt, SENT_AT);
  assert.deepEqual(d.parts.map((p) => p.messageId), [CHILD_1, CHILD_2]);
  assert.deepEqual(d.parts.map((p) => p.decision.post.messageId), [CHILD_1, CHILD_2]);
  assert.deepEqual(d.parts.map((p) => p.seen), [false, false]);
  assert.equal(d.parts[0].decision.post.originalText, PART_1);
  assert.equal(d.parts[1].decision.item?.sourceMessageId, CHILD_2, "the market item carries the child's id");

  const reseen = decide(input({ seen: (id) => id === PARENT || id === CHILD_1 }));
  assert.equal(reseen.action, "split_requests", "a parent and first child already seen still split");
  if (reseen.action !== "split_requests") return;
  assert.equal(reseen.parentSeen, true);
  assert.deepEqual(reseen.parts.map((p) => p.seen), [true, false]);

  const storedParent = decide(input({ stored: (id) => id === PARENT, seen: (id) => id === PARENT }));
  assert.deepEqual(storedParent, { action: "ignore", reason: "already seen" }, "a stored parent is never split");
});
