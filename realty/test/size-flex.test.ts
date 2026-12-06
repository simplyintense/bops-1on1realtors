import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_COOKIE, gateConfig, makeSession } from "../../lib/gate.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { emailable } from "../flow/size-gate.ts";
import type { Listing } from "../flow/source.ts";
import { interpret, postRecordOf } from "../flow/periskope.ts";
import { automatchRun, type AutomatchRow } from "../node/automatch.ts";
import { loadAutoMatchAlerts, syncAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";
import { setSizeFlex } from "../node/size-flex.ts";

/**
 * "Client is flexible on size" (realty/node/size-flex.ts, app/api/realty/size-flex). Size no longer has a hold-to-confirm band: a figure
 * 70% of the least asked or more is a fit and is sent with no confirm, and a figure below 70% is out. So the agent's confirm changes no
 * size verdict, and no row is ever waiting on it. These tests pin that, and that the confirm record, its route checks and the alert path
 * still behave. Invented people, listings and 555 numbers only. Nothing is sent: the alert path is run with its sending switched on but
 * its transport faked, and the CRM is a fake seam.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const OWNER = "owner@1on1.example";
const DANA = "dana@1on1.example"; // agent 7: holds the listings below
const EVE = "eve@1on1.example"; // agent 8: holds none
const GATE = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example", BOPS_OWNER_EMAILS: OWNER };
const cfg = gateConfig(GATE);
if (!cfg || cfg === "misconfigured") throw new Error("test config");

const AREAS = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }]);
const AGENTS: SeamAgent[] = [
  { id: 7, name: "Dana Holder", email: DANA, phone: null },
  { id: 8, name: "Eve Tester", email: EVE, phone: null },
];
const FLAT = (over: Partial<Listing> = {}): Listing => ({
  id: "flat-1",
  title: "Test flat, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9_000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/test-flat",
  propertyKind: "rental",
  ...over,
});

/**
 * The ask asks for 1,000 sq ft. 780 sq ft is 78% of it: at or above 70%, so a fit ("a little under"), sent with no confirm. 690 sq ft is
 * 69%: out, not on the list. 1,000 fits, and no floor area listed is unknown: sent, scored lower.
 */
const LITTLE = "Little under flat, Westmoorings";
const SMALL = "Small flat, Westmoorings";
const VERIFY = "Verify flat, Westmoorings";
const FITS = "Fits flat, Westmoorings";
const LISTINGS = [
  FLAT({ id: "little", title: LITTLE, url: "https://1on1realtors.com/property/little-under-flat", squareFeet: "780 sq ft" }),
  FLAT({ id: "small", title: SMALL, url: "https://1on1realtors.com/property/small-flat", squareFeet: "690 sq ft" }),
  FLAT({ id: "verify", title: VERIFY, url: "https://1on1realtors.com/property/verify-flat" }),
  FLAT({ id: "fits", title: FITS, url: "https://1on1realtors.com/property/fits-flat", squareFeet: "1,000 sq ft" }),
];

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
const SEAM = fakeSeam(LISTINGS, AGENTS);

const ASK_TEXT = "Looking to rent a 2 bed apartment in Westmoorings, 1,000 sq ft, up to TT$9,000";
const ASK_1 = "msg-size-flex-1";
const ASK_2 = "msg-size-flex-2";
const REQ_1 = requestIdOf(ASK_1);
const REQ_2 = requestIdOf(ASK_2);
const MISSING = "ffffffffffffffffffffffff";

/** Two asks for the same flat, from two different renters (so they are two asks, not one folded repost). */
function seeded(): string {
  const root = mkdtempSync(join(tmpdir(), "size-flex-"));
  const demand = (messageId: string, senderPhone: string) => ({
    messageId,
    chatId: "chat-size-flex@g.us",
    groupName: "Test Group A",
    sentAt: ago(1),
    category: "buyer_request",
    senderPhone,
    senderName: "Test Renter",
    area: "Westmoorings",
    price: 9_000,
    currency: "TTD",
    beds: 2,
    type: "apartment",
    listingType: "rent",
    originalText: ASK_TEXT,
  });
  writeFileSync(join(root, "demand.jsonl"), [demand(ASK_1, "+18685550199"), demand(ASK_2, "+18685550198")].map((r) => JSON.stringify(r)).join("\n") + "\n");
  return root;
}

const runRows = async (root: string): Promise<AutomatchRow[]> => (await automatchRun({ env: GATE, root, seam: SEAM, areas: AREAS, now: NOW })).result.pairs;

function must<T>(v: T | undefined | null): T {
  assert.ok(v, "expected a matching row");
  return v;
}

/** The row for one ask and one listing title, as the page sees it. */
const rowFor = (pairs: AutomatchRow[], requestId: string, title: string) => pairs.find((p) => p.ask.postId === requestId && p.listing.title === title);

/** A signed-in (or signed-out) request to the route, with the given body. */
const flexRoute = async (root: string, body: unknown, email: string | null): Promise<{ status: number; body: Record<string, unknown> }> => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (email) headers.cookie = `${GATE_COOKIE}=${await makeSession(email, cfg)}`;
  return setSizeFlex(new Request("https://bops.example/api/realty/size-flex", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }), {
    env: GATE,
    root,
    now: () => NOW,
    seam: SEAM,
    areas: AREAS,
  });
};

const NOT_WAITING = { status: 409, body: { error: "That match isn't waiting on a size confirm." } };

test("the store: a confirm is idempotent, the first who and when stand, and clearing takes it off", () => {
  const store = new PeriskopeStore(mkdtempSync(join(tmpdir(), "size-flex-store-")));
  assert.deepEqual(store.sizeFlexConfirms(), []);
  assert.deepEqual(store.confirmSizeFlex([REQ_1], OWNER, "2026-12-01T10:00:00.000Z"), { changed: true });
  assert.deepEqual(store.confirmSizeFlex([REQ_1], EVE, "2026-12-01T11:00:00.000Z"), { changed: false }, "a second confirm of the same ask changes nothing");
  assert.deepEqual(store.sizeFlexConfirms(), [{ requestId: REQ_1, by: OWNER, at: "2026-12-01T10:00:00.000Z" }]);
  assert.deepEqual(store.clearSizeFlex([REQ_1]), { changed: true });
  assert.deepEqual(store.clearSizeFlex([REQ_1]), { changed: false }, "clearing twice changes nothing");
  assert.deepEqual(store.sizeFlexConfirms(), []);
});

test("the store: pruning drops the confirm of a request that is gone, and keeps one whose post is still stored", () => {
  const root = mkdtempSync(join(tmpdir(), "size-flex-prune-"));
  const store = new PeriskopeStore(root);
  const post = postRecordOf({
    message: { messageId: ASK_1, chatId: "group-1@g.us", sender: "18685550199@c.us", senderName: "Test Renter", chatName: "Test Group", body: ASK_TEXT, hasText: true, textOnly: true, fromMe: false, mediaUrls: [], sentAt: ago(1) },
    phone: "+18685550199",
    interpretation: interpret(ASK_TEXT),
    sentAt: ago(1),
  });
  store.reprojectObservation([post]);
  store.confirmSizeFlex([REQ_1, requestIdOf("a request that is gone")], OWNER, ago(0));
  store.pruneMatchStatuses();
  assert.deepEqual(store.sizeFlexConfirms().map((r) => r.requestId), [REQ_1]);
});

test("a figure 70% of the ask (780 sq ft for 1,000) is a fit: sent with no confirm, with the little-under note, and emailable", async () => {
  const root = seeded();
  const little = must(rowFor(await runRows(root), REQ_1, LITTLE));
  assert.equal(little.sizeHold, undefined, "not held");
  assert.equal(little.sizeFlex, undefined, "no confirm was needed or given");
  assert.ok(little.reason.endsWith("780 sq ft floor area is a little under the 1,000 sq ft or more asked"), little.reason);
  assert.equal(emailable([little]).length, 1, "a fit is emailable");
});

test("a figure under 70% (690 sq ft for 1,000) is out: it is not on the list for either ask", async () => {
  const root = seeded();
  const pairs = await runRows(root);
  assert.equal(rowFor(pairs, REQ_1, SMALL), undefined, "69% of the ask is out");
  assert.equal(rowFor(pairs, REQ_2, SMALL), undefined, "and for the other renter too");
});

test("the route refuses: 401 signed out, 403 for an agent who holds no such listing, and nothing is written", async () => {
  const root = seeded();
  const little = must(rowFor(await runRows(root), REQ_1, LITTLE));
  const body = { requestId: REQ_1, listingKey: little.listingKey };
  assert.equal((await flexRoute(root, body, null)).status, 401);
  const eve = await flexRoute(root, body, EVE);
  assert.equal(eve.status, 403);
  assert.deepEqual(eve.body, { error: "That listing isn't yours." });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});

test("the route: a bad body is 400, a pair not on the page is 404, and nothing is written", async () => {
  const root = seeded();
  const little = must(rowFor(await runRows(root), REQ_1, LITTLE));
  assert.equal((await flexRoute(root, "not json", OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: "NOT-A-REQUEST-ID", listingKey: little.listingKey }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1.slice(0, 23), listingKey: little.listingKey }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: "" }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: little.listingKey, clear: "yes" }, OWNER)).status, 400);
  const missing = await flexRoute(root, { requestId: MISSING, listingKey: little.listingKey }, OWNER);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "That match isn't on the Automatch page." });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});

test("the route: no row is waiting on a size confirm, so a confirm (fit, unknown or little under) is 409 and writes nothing", async () => {
  const root = seeded();
  const pairs = await runRows(root);
  const little = must(rowFor(pairs, REQ_1, LITTLE));
  const fits = must(rowFor(pairs, REQ_1, FITS));
  const verify = must(rowFor(pairs, REQ_1, VERIFY));
  assert.equal(verify.sizeHold, undefined, "an unknown size is not held");
  assert.equal(verify.sizeUnknown?.points, 5, "it is scored lower instead");
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: fits.listingKey }, OWNER), NOT_WAITING);
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: verify.listingKey }, OWNER), NOT_WAITING, "an unknown size has nothing to confirm");
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: little.listingKey }, OWNER), NOT_WAITING, "a little-under fit is sent, not held");
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: little.listingKey, clear: true }, OWNER), { status: 409, body: { error: "That match isn't confirmed flexible on size." } });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), [], "nothing is written");
});

test("the confirm changes no size verdict: a little-under fit is the same with or without a stored confirm", async () => {
  const root = seeded();
  const before = must(rowFor(await runRows(root), REQ_1, LITTLE));
  new PeriskopeStore(root).confirmSizeFlex([REQ_1], OWNER, NOW.toISOString());
  const after = must(rowFor(await runRows(root), REQ_1, LITTLE));
  assert.equal(after.sizeHold, undefined);
  assert.equal(after.score, before.score, "the score is the same");
  assert.equal(after.reason, before.reason, "the reason is the same");
});

test("the alert path: a little-under fit is an alert with no confirm; the 69% flat is never alerted or sent", async () => {
  const root = seeded();
  // Sending switched on and the Resend key set (a fake value), with the transport faked: nothing out of size may reach it.
  const env = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", RESEND_API_KEY: "re_test_fake_key_only" };
  const little = must(rowFor(await runRows(root), REQ_1, LITTLE));
  const alerts = await loadAutoMatchAlerts({ env, root, seam: SEAM, areas: AREAS, now: NOW });
  assert.equal(alerts.alerts.some((a) => a.requestId === REQ_1 && a.listingKey === little.listingKey), true, "a fit is an alert without a confirm");
  assert.equal(alerts.alerts.some((a) => a.listingTitle === "Small, Westmoorings, 2-bed apartment"), false, "the 69% flat is not an alert");

  const calls: string[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    calls.push(String(init.body ?? ""));
    return new Response(JSON.stringify({ id: "test-send" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  await syncAutoMatchAlerts({ env, root, seam: SEAM, areas: AREAS, now: NOW, fetch });
  assert.equal(calls.some((body) => body.includes("small-flat")), false, "no send mentions the out-of-size listing");
});

test("a confirm is per ask and changes nothing for either: the other renter's little-under fit is sent too, and the unknown-size flat is scored lower", async () => {
  const root = seeded();
  const pairs = await runRows(root);
  const little2 = must(rowFor(pairs, REQ_2, LITTLE));
  assert.equal(little2.sizeHold, undefined, "the other request's fit is not held either");
  const unknown = must(rowFor(pairs, REQ_1, VERIFY));
  assert.equal(unknown.sizeUnknown?.points, 5, "the unknown size stays on the same ask");
  assert.equal(unknown.sizeFlex, undefined, "and is not a flex confirm");
  assert.deepEqual(
    emailable(pairs.filter((p) => p.ask.postId === REQ_2)).map((p) => p.listing.title).sort(),
    [FITS, LITTLE, VERIFY].sort(),
    "every size fit or unknown-size flat is emailable; the 69% flat is not on the list",
  );
});
