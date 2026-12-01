import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_OPEN_PATHS, agentMayReach } from "../../lib/gate.ts";
import { safeSsoNext } from "../../lib/sso.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { leadCardId, type LeadInput } from "../flow/automatch-leads.ts";
import {
  firstSentByKey,
  holdingAgentAlerts,
  leadCardQueryOf,
  type HoldingAlertPair,
} from "../flow/holding-agent-alerts.ts";
import type { AlertSentRow } from "../flow/automatch-alert.ts";
import type { StatusRow } from "../flow/match-status.ts";
import { NOT_CONNECTED, type CrmSeam, type SeamAgent } from "../flow/crm-seam.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun } from "../node/automatch.ts";
import { holdingAsksOf, holdingListingsOf, holdingPairsOf, loadHoldingAgentAlerts } from "../node/holding-agent-alerts.ts";
import { ourListingKey } from "../flow/agent-feedback.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";

/**
 * The CRM's read of Auto-Match alerts that actually went out, for listings the ?email= agent holds. Never the owner-all view,
 * no phone, 503 when the CRM can't be read, and /realty/desk?card= treated like the hash. Invented people and 555 numbers only.
 */

const NOW = new Date("2026-11-14T12:00:00.000Z");
const HOUR = 3_600_000;
const OWNER = "owner@1on1.example";
const DANA = "dana@1on1.example";
const EVE = "eve@1on1.example";
const KEY = "url:https://1on1realtors.com/property/third-urban";
const KEY2 = "url:https://1on1realtors.com/property/second-flat";
const RID = "0123456789abcdef01234567";
const RID2 = "89abcdef0123456789abcdef";
const TOKEN = "test-automatch-token-not-real";
const AUTH = `Bearer ${TOKEN}`;
const ENV = { BOPS_AUTOMATCH_TOKEN: TOKEN, BOPS_OWNER_EMAILS: OWNER };

const LEAD = (ask: Partial<LeadInput["ask"]> = {}, listing: Partial<LeadInput["listing"]> = {}, listingKey = KEY): HoldingAlertPair => ({
  listingKey,
  ask: {
    postId: RID,
    area: "Maraval",
    beds: 3,
    budget: 4_300_000,
    currency: "TTD",
    type: "townhouse",
    listingType: "sale",
    lastSeenAt: NOW.toISOString(),
    senderName: "Dana Tester",
    firm: "Test Realty Co",
    senderPhone: "",
    originalText: null,
    ...ask,
  },
  listing: { title: "THIRD URBAN", url: "https://1on1realtors.com/property/third-urban", price: 3_700_000, currency: "TTD", ttdEquiv: null, agentId: 7, agentName: "Dana Holder", ...listing },
});

const AGENTS = [
  { id: 7, email: DANA },
  { id: 8, email: EVE },
];

const sent = (over: Partial<AlertSentRow> = {}): AlertSentRow => ({
  requestId: RID,
  listingKey: KEY,
  at: new Date(NOW.getTime() - HOUR).toISOString(),
  kind: "sent",
  ...over,
});

const run = (email: string | null, o: { agents?: { id: number; email: string | null }[]; pairs?: HoldingAlertPair[]; listings?: { listingKey: string; listing: LeadInput["listing"] }[]; asks?: LeadInput["ask"][]; sent?: AlertSentRow[]; statuses?: StatusRow[]; now?: Date } = {}) =>
  holdingAgentAlerts(email, {
    agents: o.agents ?? AGENTS,
    pairs: o.pairs ?? [LEAD()],
    ...(o.listings ? { listings: o.listings } : {}),
    ...(o.asks ? { asks: o.asks } : {}),
    sent: o.sent ?? [sent()],
    statuses: o.statuses ?? [],
    now: o.now ?? NOW,
  });

const jsonOf = (rows: unknown) => JSON.stringify(rows);

test("an agent gets only sent alerts on listings they hold; another agent, a non-agent and an owner who is not an agent get none", () => {
  const evePair = LEAD({ postId: RID2 }, { agentId: 8, agentName: "Eve Other", title: "SECOND FLAT", url: "https://1on1realtors.com/property/second-flat" }, KEY2);
  const pairs = [LEAD(), evePair];
  const rows = [sent(), sent({ requestId: RID2, listingKey: KEY2 })];
  const dana = run(DANA, { pairs, sent: rows });
  assert.equal(dana.length, 1);
  assert.equal(dana[0].leadCardId, leadCardId(RID, KEY));
  assert.equal(dana[0].holdingAgentEmail, DANA);
  assert.equal(dana[0].listingTitle, "Third Urban");
  assert.match(dana[0].ask, /Looking to buy/);
  assert.equal(dana[0].outcome, null);
  assert.equal(dana[0].stale, false);

  const eve = run(EVE, { pairs, sent: rows });
  assert.equal(eve.length, 1);
  assert.equal(eve[0].holdingAgentEmail, EVE);
  assert.equal(eve[0].leadCardId, leadCardId(RID2, KEY2));

  assert.deepEqual(run(OWNER, { pairs, sent: rows }), [], "an owner who is not a CRM agent does not get every alert");
  assert.deepEqual(run("nobody@1on1.example", { pairs, sent: rows }), []);
  assert.deepEqual(run(null, { pairs, sent: rows }), []);
  assert.deepEqual(run(` ${DANA.toUpperCase()} `, { pairs, sent: rows }).map((a) => a.holdingAgentEmail), [DANA], "mixed-case email still scopes to that agent");
});

test("a desk owner who also holds listings still only gets those listings, each row naming that owner as holding agent", () => {
  const agents = [
    { id: 7, email: OWNER },
    { id: 8, email: EVE },
  ];
  const pairs = [LEAD({}, { agentId: 7, agentName: "Owner Holder" }), LEAD({ postId: RID2 }, { agentId: 8, agentName: "Eve Other" }, KEY2)];
  const rows = [sent(), sent({ requestId: RID2, listingKey: KEY2 })];
  const mine = run(OWNER, { agents, pairs, sent: rows });
  assert.equal(mine.length, 1);
  assert.equal(mine[0].holdingAgentEmail, OWNER);
  assert.equal(mine[0].leadCardId, leadCardId(RID, KEY));
  assert.equal(run(EVE, { agents, pairs, sent: rows })[0]?.holdingAgentEmail, EVE);
});

test("suppressed alerts, unassigned listings, and sent alerts whose listing is no longer on the CRM are omitted", () => {
  const unassigned = LEAD({ postId: RID2 }, { agentId: null, agentName: null }, KEY2);
  const rows = [
    sent({ kind: "suppressed" }),
    sent({ requestId: RID2, listingKey: KEY2, kind: "sent" }),
    sent({ requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey: "url:https://gone.example/x", kind: "sent" }),
  ];
  assert.deepEqual(run(DANA, { pairs: [LEAD(), unassigned], listings: [{ listingKey: KEY, listing: LEAD().listing }, { listingKey: KEY2, listing: unassigned.listing }], sent: rows }), []);
  assert.deepEqual(run(OWNER, { pairs: [LEAD(), unassigned], listings: [{ listingKey: KEY, listing: LEAD().listing }], sent: rows }), []);
});

test("a sent alert with no current Automatch pair is still returned when that agent holds the CRM listing, marked or not", () => {
  const gone = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const listing = { listingKey: KEY, listing: LEAD().listing };
  const rows = [sent({ requestId: gone, listingKey: KEY, at: new Date(NOW.getTime() - 5 * HOUR).toISOString() })];
  const bare = run(DANA, { pairs: [], listings: [listing], sent: rows });
  assert.equal(bare.length, 1);
  assert.equal(bare[0].holdingAgentEmail, DANA);
  assert.equal(bare[0].leadCardId, leadCardId(gone, KEY));
  assert.equal(bare[0].listingTitle, "Third Urban");
  assert.equal(bare[0].ask, "", "no stored ask, and nothing is guessed");
  assert.equal(bare[0].outcome, null);
  assert.equal(bare[0].stale, true);

  const asks = [{ ...LEAD().ask, postId: gone, senderPhone: "", originalText: null }];
  const withAsk = run(DANA, { pairs: [], listings: [listing], asks, sent: rows });
  assert.equal(withAsk[0].ask, "Looking to buy a 3-bed townhouse in Maraval, around TT$4.3m");

  const at = NOW.toISOString();
  const marked = run(DANA, {
    pairs: [],
    listings: [listing],
    sent: rows,
    statuses: [{ requestId: gone, listingKey: KEY, status: "contacted", by: DANA, at }],
  });
  assert.equal(marked[0].outcome, "contacted");
  assert.equal(marked[0].by, DANA);
  assert.equal(marked[0].at, at);
  assert.equal(marked[0].stale, false);

  assert.deepEqual(run(EVE, { pairs: [], listings: [listing], sent: rows }), []);
  assert.deepEqual(run(OWNER, { pairs: [], listings: [listing], sent: rows }), []);
});

test("a listing whose CRM agent has no email is omitted, so every row names a holding agent", () => {
  const agents = [{ id: 7, email: null }, { id: 8, email: EVE }];
  assert.deepEqual(run(DANA, { agents }), []);
  assert.deepEqual(run("dana@1on1.example", { agents: [{ id: 7, email: "  DANA@1on1.example " }] })[0]?.holdingAgentEmail, DANA);
});

test("the first time the alert actually went out is the sentAt; a later sent row for the same pair does not replace it", () => {
  const first = new Date(NOW.getTime() - 5 * HOUR).toISOString();
  const later = new Date(NOW.getTime() - HOUR).toISOString();
  const rows = [sent({ at: later }), sent({ at: first })];
  assert.deepEqual(firstSentByKey(rows).map((r) => r.at), [first]);
  const [row] = run(DANA, { sent: rows, now: NOW });
  assert.equal(row.sentAt, first);
  assert.equal(row.stale, true, "stale is measured from that first sentAt, like the daily email");
  const fresh = run(DANA, { sent: [sent({ at: new Date(NOW.getTime() - HOUR).toISOString() })], now: NOW });
  assert.equal(fresh[0].stale, false);
});

test("an outcome, who, when and reason come from the match record; an outcome clears stale; skipping a reason leaves it null", () => {
  const at = new Date(NOW.getTime() - 30 * 60_000).toISOString();
  const marked: StatusRow = { requestId: RID, listingKey: KEY, status: "not-a-fit", by: DANA, at, reason: "wrong-area" };
  const [row] = run(DANA, { sent: [sent({ at: new Date(NOW.getTime() - 5 * HOUR).toISOString() })], statuses: [marked] });
  assert.equal(row.outcome, "not-a-fit");
  assert.equal(row.outcomeLabel, "Not a fit");
  assert.equal(row.by, DANA);
  assert.equal(row.at, at);
  assert.equal(row.reason, "wrong-area");
  assert.equal(row.reasonLabel, "Wrong area");
  assert.equal(row.stale, false);
  const bare: StatusRow = { requestId: RID, listingKey: KEY, status: "contacted", by: DANA, at };
  const [plain] = run(DANA, { statuses: [bare] });
  assert.equal(plain.reason, null);
  assert.equal(plain.reasonLabel, null);
  assert.equal(plain.outcomeLabel, "Contacted");
});

test("a row never carries a phone, WhatsApp link, message body or group name, even when the pair still has them", () => {
  const dirty = LEAD({ senderPhone: "+18685550199", originalText: "call me at +18685550199 from Test Group A" });
  const [row] = run(DANA, { pairs: [dirty] });
  const s = jsonOf(row);
  assert.doesNotMatch(s, /18685550199|wa\.me|senderPhone|originalText|groupName|Test Group/i);
  assert.equal("senderPhone" in row, false);
  assert.equal("waUrl" in row, false);
});

test("holdingPairsOf drops the poster's number and the message body before the GET reads the pair", () => {
  const mapped = holdingPairsOf([
    {
      score: 90,
      band: "strong",
      reason: "same area",
      listingKey: KEY,
      posts: 1,
      asked: 1,
      foldedPostIds: [],
      ask: {
        id: "x",
        area: "Maraval",
        beds: 3,
        budget: 1,
        currency: "TTD",
        type: "townhouse",
        listingType: "sale",
        lastSeenAt: NOW.toISOString(),
        senderName: "Dana Tester",
        firm: null,
        senderPhone: "+18685550199",
        postId: RID,
        originalText: "hi from a group",
      },
      listing: {
        title: "THIRD URBAN",
        url: "https://1on1realtors.com/property/third-urban",
        area: "Maraval",
        price: 1,
        currency: "TTD",
        ttdEquiv: null,
        beds: 3,
        type: "townhouse",
        address: null,
        agentName: "Dana Holder",
        agentId: 7,
        fingerprint: "fp",
      },
    },
  ]);
  assert.equal(mapped[0].ask.senderPhone, "");
  assert.equal(mapped[0].ask.originalText, null);
  assert.equal(mapped[0].ask.postId, RID);
});

/* ---------------- Node: bearer, CRM fail-closed, no writes ---------------- */

const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1",
  title: "Test flat, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/test-flat-westmoorings",
  ...over,
});

const AREAS = new MemoryAreaResolver([
  { name: "Westmoorings", region: "North West" as const, neighbours: ["Glencoe"] },
  { name: "Glencoe", region: "North West" as const, neighbours: ["Westmoorings"] },
]);

const DANA_AGENT: SeamAgent = { id: 7, name: "Dana Holder", email: DANA, phone: null };
const EVE_AGENT: SeamAgent = { id: 8, name: "Eve Other", email: EVE, phone: null };
const OWNER_AS_SEVEN: SeamAgent = { id: 7, name: "Owner Holder", email: OWNER, phone: null };

const DEMAND_ROW = {
  messageId: "msg-demand-1",
  chatId: "chat-test@g.us",
  groupName: "Test Group A",
  sentAt: new Date(NOW.getTime() - 2 * 24 * HOUR).toISOString(),
  category: "buyer_request",
  senderPhone: "+18685550199",
  senderName: "Test Renter",
  area: "Westmoorings",
  price: 9000,
  currency: "TTD",
  beds: 2,
  type: "apartment",
  listingType: "rent",
  originalText: "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000. Call +18685550199",
};

const REQUEST = requestIdOf("msg-demand-1");

function storeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "holding-agent-alerts-"));
  writeFileSync(join(root, "demand.jsonl"), `${JSON.stringify(DEMAND_ROW)}\n`);
  return root;
}

function fakeSeam(listings: Listing[], agents: SeamAgent[]): CrmSeam {
  return {
    connected: true,
    async listings() {
      return { status: "ok", listings };
    },
    async agents() {
      return agents;
    },
  };
}

const load = (email: string | null, auth: string | null, o: { root: string; seam: CrmSeam; env?: Record<string, string | undefined>; now?: Date }) =>
  loadHoldingAgentAlerts({ authorization: auth, email }, o.env ?? ENV, { seam: o.seam, root: o.root, areas: AREAS, now: o.now ?? NOW });

test("503 when the token is unset, 401 when it is missing or wrong, 400 when the email is missing or not an email", async () => {
  const root = storeRoot();
  const seam = fakeSeam([LISTING()], [DANA_AGENT]);
  for (const env of [{}, { BOPS_AUTOMATCH_TOKEN: "" }, { BOPS_AUTOMATCH_TOKEN: "   " }]) {
    assert.equal((await load(DANA, AUTH, { root, seam, env })).status, 503);
  }
  for (const auth of [null, "", "Bearer nope", "Basic " + TOKEN, TOKEN]) {
    assert.equal((await load(DANA, auth, { root, seam })).status, 401);
  }
  for (const email of [null, "", "   ", "not-an-email", "dana@"]) {
    assert.equal((await load(email, AUTH, { root, seam })).status, 400);
  }
});

test("503 when the CRM cannot be read, never an empty alerts list", async () => {
  const root = storeRoot();
  const throws: CrmSeam = {
    connected: true,
    async listings() {
      throw new Error("crm down");
    },
    async agents() {
      return [DANA_AGENT];
    },
  };
  const down = await load(DANA, AUTH, { root, seam: throws });
  assert.equal(down.status, 503);
  assert.equal("alerts" in down.body, false);
  const disconnected = await load(DANA, AUTH, { root, seam: NOT_CONNECTED });
  assert.equal(disconnected.status, 503);
  assert.equal("alerts" in disconnected.body, false);
});

test("the GET returns that agent's sent alert with outcome fields, never another agent's, never a phone, and writes nothing", async () => {
  const root = storeRoot();
  const second: Listing = LISTING({ id: "2", title: "Second flat, Westmoorings", url: "https://1on1realtors.com/property/second-flat", agentId: 8 });
  const seam = fakeSeam([LISTING(), second], [DANA_AGENT, EVE_AGENT]);
  const ran = await automatchRun({ seam, root, areas: AREAS, now: NOW, env: ENV });
  const danaKey = ran.result.pairs.find((p) => p.listing.agentId === 7)?.listingKey;
  const eveKey = ran.result.pairs.find((p) => p.listing.agentId === 8)?.listingKey;
  assert.ok(danaKey && eveKey);
  const store = new PeriskopeStore(root);
  const sentAt = new Date(NOW.getTime() - HOUR).toISOString();
  store.recordAutomatchAlertSent([
    { requestId: REQUEST, listingKey: danaKey, at: sentAt, kind: "sent" },
    { requestId: REQUEST, listingKey: eveKey, at: sentAt, kind: "sent" },
    { requestId: REQUEST, listingKey: danaKey, at: sentAt, kind: "suppressed" },
  ]);
  const markedAt = NOW.toISOString();
  store.setMatchStatus({ requestId: REQUEST, listingKey: danaKey, status: "contacted", by: DANA, at: markedAt, reason: "already-with-another-agent" });

  const mine = await load(DANA, AUTH, { root, seam });
  assert.equal(mine.status, 200);
  const alerts = (mine.body as { ok: boolean; alerts: Record<string, unknown>[] }).alerts;
  assert.equal(mine.body.ok, true);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].holdingAgentEmail, DANA);
  assert.equal(alerts[0].leadCardId, leadCardId(REQUEST, danaKey));
  assert.equal(alerts[0].sentAt, sentAt);
  assert.equal(alerts[0].outcome, "contacted");
  assert.equal(alerts[0].outcomeLabel, "Contacted");
  assert.equal(alerts[0].by, DANA);
  assert.equal(alerts[0].at, markedAt);
  assert.equal(alerts[0].reason, "already-with-another-agent");
  assert.equal(alerts[0].stale, false);
  assert.match(String(alerts[0].ask), /Looking to rent/);
  assert.match(String(alerts[0].listingTitle), /Westmoorings/);
  assert.doesNotMatch(String(alerts[0].listingTitle), /18685550199/);

  const s = JSON.stringify(mine.body);
  assert.doesNotMatch(s, /18685550199|wa\.me|senderPhone|originalText|groupName|Test Group|chat-test/i);

  const eve = await load(EVE, AUTH, { root, seam });
  assert.equal((eve.body as { alerts: unknown[] }).alerts.length, 1);
  assert.equal((eve.body as { alerts: { holdingAgentEmail: string }[] }).alerts[0].holdingAgentEmail, EVE);

  const owner = await load(OWNER, AUTH, { root, seam });
  assert.equal(owner.status, 200);
  assert.deepEqual((owner.body as { alerts: unknown[] }).alerts, [], "owner-all is never used");

  const unknown = await load("agentless@1on1.example", AUTH, { root, seam });
  assert.equal(unknown.status, 200);
  assert.deepEqual((unknown.body as { alerts: unknown[] }).alerts, []);

  assert.equal(existsSync(join(root, "match-seen.jsonl")), false, "the GET does not write match-seen");
  assert.equal(new PeriskopeStore(root).matchStatuses().length, 1, "the GET does not add an outcome");
});

test("a sent alert with no current pair is still returned: sold listing, parked ask, or already marked; a listing gone from the CRM is omitted", async () => {
  const root = storeRoot();
  const sold = LISTING({ id: "2", title: "Sold house, Westmoorings", status: "sold", url: "https://1on1realtors.com/property/sold-house" });
  const seam = fakeSeam([LISTING(), sold], [DANA_AGENT, EVE_AGENT]);
  const ran = await automatchRun({ seam, root, areas: AREAS, now: NOW, env: ENV });
  const activeKey = ran.result.pairs.find((p) => p.listing.agentId === 7)?.listingKey;
  assert.ok(activeKey);
  assert.equal(ran.result.pairs.some((p) => /Sold/.test(p.listing.title)), false, "a sold listing is not on Automatch");
  const soldKey = ourListingKey(sold);
  const store = new PeriskopeStore(root);
  const sentAt = new Date(NOW.getTime() - HOUR).toISOString();
  store.recordAutomatchAlertSent([
    { requestId: REQUEST, listingKey: soldKey, at: sentAt, kind: "sent" },
    { requestId: REQUEST, listingKey: "url:https://gone.example/x", at: sentAt, kind: "sent" },
  ]);

  const gone = await load(DANA, AUTH, { root, seam });
  const alerts = (gone.body as { alerts: Record<string, unknown>[] }).alerts;
  assert.equal(gone.status, 200);
  assert.equal(alerts.length, 1, "the listing that left the CRM cannot name a holder, so that row is omitted");
  assert.equal(alerts[0].holdingAgentEmail, DANA);
  assert.equal(alerts[0].leadCardId, leadCardId(REQUEST, soldKey));
  assert.equal(alerts[0].outcome, null);
  assert.match(String(alerts[0].ask), /Looking to rent/);
  assert.match(String(alerts[0].listingTitle), /Westmoorings/);
  assert.doesNotMatch(JSON.stringify(gone.body), /18685550199|wa\.me|Test Group|gone\.example/i);

  store.setKindOverride({ messageId: "msg-demand-1", status: "parked", by: "test", at: NOW.toISOString() });
  store.recordAutomatchAlertSent([{ requestId: REQUEST, listingKey: activeKey, at: sentAt, kind: "sent" }]);
  const parkedRun = await automatchRun({ seam, root, areas: AREAS, now: NOW, env: ENV });
  assert.equal(parkedRun.result.pairs.length, 0, "the parked ask is not on Automatch");
  const parked = await load(DANA, AUTH, { root, seam });
  const parkedAlerts = (parked.body as { alerts: { leadCardId: string; ask: string; outcome: string | null }[] }).alerts;
  assert.equal(parkedAlerts.length, 2);
  assert.deepEqual(parkedAlerts.map((a) => a.leadCardId).sort(), [leadCardId(REQUEST, activeKey), leadCardId(REQUEST, soldKey)].sort());
  assert.ok(parkedAlerts.every((a) => /Looking to rent/.test(a.ask)));
  assert.ok(parkedAlerts.every((a) => a.outcome === null));

  store.setMatchStatus({ requestId: REQUEST, listingKey: soldKey, status: "not-a-fit", by: DANA, at: NOW.toISOString(), reason: "wrong-area" });
  const marked = await load(DANA, AUTH, { root, seam });
  const soldRow = (marked.body as { alerts: { leadCardId: string; outcome: string; reason: string; stale: boolean }[] }).alerts.find((a) => a.leadCardId === leadCardId(REQUEST, soldKey));
  assert.equal(soldRow?.outcome, "not-a-fit");
  assert.equal(soldRow?.reason, "wrong-area");
  assert.equal(soldRow?.stale, false);

  assert.deepEqual((await load(EVE, AUTH, { root, seam })).body.alerts, []);
  assert.deepEqual((await load(OWNER, AUTH, { root, seam })).body.alerts, [], "owner-all is never used");
  assert.equal(existsSync(join(root, "match-seen.jsonl")), false);
});

test("holdingListingsOf and holdingAsksOf drop the phone and keep a parked ask and a sold listing", () => {
  const sold = LISTING({ id: "2", status: "sold", url: "https://1on1realtors.com/property/sold-house", agentId: 7 });
  const mapped = holdingListingsOf([sold, LISTING({ id: "3", agentId: 0 })], [DANA_AGENT]);
  assert.equal(mapped[0].listingKey, ourListingKey(sold));
  assert.equal(mapped[0].listing.agentId, 7);
  assert.equal(mapped[1].listing.agentId, null, "unassigned stays nobody's");
  const asks = holdingAsksOf([
    {
      id: "1",
      tab: "demand",
      kind: "demand",
      senderPhone: "+18685550199",
      senderName: "Test Renter",
      firm: null,
      category: "buyer_request",
      chatId: "chat-test@g.us",
      firstSentAt: NOW.toISOString(),
      lastSentAt: NOW.toISOString(),
      timesSeen: 1,
      groups: ["Test Group A"],
      messageIds: ["msg-demand-1", "msg-demand-1b"],
      area: "Westmoorings",
      development: null,
      price: 9000,
      currency: "TTD",
      beds: 2,
      baths: 1,
      type: "apartment",
      listingType: "rent",
      intent: "rent",
      propertyClass: null,
      notes: null,
      originalText: "call +18685550199",
      status: "parked",
    },
  ]);
  assert.equal(asks.length, 2);
  assert.ok(asks.every((a) => a.senderPhone === "" && a.originalText === null));
  assert.deepEqual(asks.map((a) => a.postId).sort(), [requestIdOf("msg-demand-1"), requestIdOf("msg-demand-1b")].sort());
  assert.doesNotMatch(JSON.stringify(asks), /18685550199|Test Group/);
});

test("an owner who is also the holding agent still only sees that agent's sent alerts", async () => {
  const root = storeRoot();
  const second: Listing = LISTING({ id: "2", title: "Second flat, Westmoorings", url: "https://1on1realtors.com/property/second-flat", agentId: 8 });
  const seam = fakeSeam([LISTING(), second], [OWNER_AS_SEVEN, EVE_AGENT]);
  const ran = await automatchRun({ seam, root, areas: AREAS, now: NOW, env: ENV });
  const ownerKey = ran.result.pairs.find((p) => p.listing.agentId === 7)?.listingKey;
  const eveKey = ran.result.pairs.find((p) => p.listing.agentId === 8)?.listingKey;
  assert.ok(ownerKey && eveKey);
  new PeriskopeStore(root).recordAutomatchAlertSent([
    { requestId: REQUEST, listingKey: ownerKey, at: NOW.toISOString(), kind: "sent" },
    { requestId: REQUEST, listingKey: eveKey, at: NOW.toISOString(), kind: "sent" },
  ]);
  const owner = await load(OWNER, AUTH, { root, seam });
  const alerts = (owner.body as { alerts: { holdingAgentEmail: string; leadCardId: string }[] }).alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].holdingAgentEmail, OWNER);
  assert.equal(alerts[0].leadCardId, leadCardId(REQUEST, ownerKey));
});

test("the path is open to the Google gate, listed as server-to-server in proxy.ts, and is not a staff session API", () => {
  const p = "/api/realty/holding-agent-alerts";
  assert.equal(GATE_OPEN_PATHS.has(p), true);
  assert.equal(GATE_OPEN_PATHS.has(`${p}/extra`), false);
  const proxy = readFileSync(new URL("../../proxy.ts", import.meta.url), "utf8");
  const line = proxy.split("\n").find((l) => l.startsWith("const TAILNET_PATHS"));
  assert.ok(line, "TAILNET_PATHS is found");
  assert.ok(line.includes(`"${p}"`));
  assert.equal(agentMayReach(p, "GET"), false, "not a staff API: it is bearer-checked");
  const route = readFileSync(new URL("../../app/api/realty/holding-agent-alerts/route.ts", import.meta.url), "utf8");
  assert.match(route, /export async function GET/);
  assert.doesNotMatch(route, /export async function POST/);
  assert.match(route, /loadHoldingAgentAlerts/);
  assert.doesNotMatch(route, /canSeeLead|owner:\s*true|staffLeads/);
});

test("leadCardQueryOf accepts only a lead card id; the desk treats ?card= like the hash", () => {
  const id = leadCardId(RID, KEY);
  assert.match(id, /^lead-[0-9a-f]{24}-[0-9a-f]{8}$/);
  assert.equal(leadCardQueryOf(id), id);
  assert.equal(leadCardQueryOf(` ${id} `), id);
  for (const bad of [null, "", "lead", id + "a", "LEAD-" + id.slice(5), "/realty/desk", "lead-xyz", "#"+id, "javascript:alert(1)"]) {
    assert.equal(leadCardQueryOf(bad), null, String(bad));
  }
  const src = readFileSync(new URL("../../app/realty/desk/lead-hash-page.tsx", import.meta.url), "utf8");
  assert.match(src, /leadCardQueryOf/);
  assert.match(src, /get\("card"\)/);
  assert.match(src, /const id = hash \|\| card \|\| ""/);
  assert.match(src, /window\.location\.replace\(`\$\{window\.location\.pathname\}\$\{window\.location\.search\}#\$\{id\}`\)/);
});

test("safeSsoNext allows /realty/desk?card=lead-… and still refuses a fragment", () => {
  const id = leadCardId(RID, KEY);
  const next = `/realty/desk?card=${id}`;
  assert.equal(safeSsoNext(next), next);
  assert.equal(safeSsoNext(`/realty/desk#${id}`), "/realty/search");
  assert.equal(safeSsoNext(`/realty/desk?card=${id}#${id}`), "/realty/search");
});
