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
 * "Client is flexible on size" (realty/node/size-flex.ts, app/api/realty/size-flex): the agent's confirm that a client can go smaller
 * releases the held flex matches of that ask to review and send. Invented people, listings and 555 numbers only. Nothing is sent: the
 * alert path is run with its sending switched on but its transport faked, and the CRM is a fake seam.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const OWNER = "owner@1on1.example";
const DANA = "dana@1on1.example"; // agent 7: holds the three listings below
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

/** The ask asks for 1,000 sq ft. 780 sq ft is under the near-miss cutoff (800) but above 75%: a flex hold. 1,000 fits, and no floor area listed is unknown: sent, scored lower. */
const FLEX = "Flex flat, Westmoorings";
const VERIFY = "Verify flat, Westmoorings";
const FITS = "Fits flat, Westmoorings";
const LISTINGS = [
  FLAT({ id: "flex", title: FLEX, url: "https://1on1realtors.com/property/flex-flat", squareFeet: "780 sq ft" }),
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

test("an owner confirms a flex-held row: 200 and changed, and the row is released to review and send", async () => {
  const root = seeded();
  const flex = must(rowFor(await runRows(root), REQ_1, FLEX));
  const r = await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey }, OWNER);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { requestId: REQ_1, listingKey: flex.listingKey, flexible: true, changed: true });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), [{ requestId: REQ_1, by: OWNER, at: NOW.toISOString() }]);
});

test("the agent holding the listing may confirm it; a second confirm changes nothing and the first who stands", async () => {
  const root = seeded();
  const flex = must(rowFor(await runRows(root), REQ_1, FLEX));
  const first = await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey }, DANA);
  assert.deepEqual(first.body, { requestId: REQ_1, listingKey: flex.listingKey, flexible: true, changed: true }, "Dana holds the listing");
  const again = await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey }, OWNER);
  assert.deepEqual(again, { status: 200, body: { requestId: REQ_1, listingKey: flex.listingKey, flexible: true, changed: false } });
  assert.equal(new PeriskopeStore(root).sizeFlexConfirms()[0].by, DANA, "the first who stands");
});

test("the route refuses: 401 signed out, 403 for an agent who holds no such listing, and nothing is written", async () => {
  const root = seeded();
  const flex = must(rowFor(await runRows(root), REQ_1, FLEX));
  const body = { requestId: REQ_1, listingKey: flex.listingKey };
  assert.equal((await flexRoute(root, body, null)).status, 401);
  const eve = await flexRoute(root, body, EVE);
  assert.equal(eve.status, 403);
  assert.deepEqual(eve.body, { error: "That listing isn't yours." });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});

test("the route: a bad body is 400, a pair not on the page is 404, and nothing is written", async () => {
  const root = seeded();
  const flex = must(rowFor(await runRows(root), REQ_1, FLEX));
  assert.equal((await flexRoute(root, "not json", OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: "NOT-A-REQUEST-ID", listingKey: flex.listingKey }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1.slice(0, 23), listingKey: flex.listingKey }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: "" }, OWNER)).status, 400);
  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey, clear: "yes" }, OWNER)).status, 400);
  const missing = await flexRoute(root, { requestId: MISSING, listingKey: flex.listingKey }, OWNER);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "That match isn't on the Automatch page." });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});

test("the route: a row that is not waiting on a size confirm is 409 (a fitting row, a row with an unknown size), and clearing an unconfirmed row is 409", async () => {
  const root = seeded();
  const pairs = await runRows(root);
  const fits = must(rowFor(pairs, REQ_1, FITS));
  const verify = must(rowFor(pairs, REQ_1, VERIFY));
  assert.equal(verify.sizeHold, undefined, "an unknown size is not held");
  assert.equal(verify.sizeUnknown?.points, 5, "it is scored lower instead");
  const notWaiting = { status: 409, body: { error: "That match isn't waiting on a size confirm." } };
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: fits.listingKey }, OWNER), notWaiting);
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: verify.listingKey }, OWNER), notWaiting, "an unknown size has no flex hold to confirm");
  const flex = must(rowFor(pairs, REQ_1, FLEX));
  assert.deepEqual(await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey, clear: true }, OWNER), { status: 409, body: { error: "That match isn't confirmed flexible on size." } });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});

test("the effect: before the confirm the flex row is held and not emailable; after it, it has who and when and is emailable; clearing puts the hold back", async () => {
  const root = seeded();
  const held = must(rowFor(await runRows(root), REQ_1, FLEX));
  assert.equal(held.sizeHold?.kind, "flex");
  assert.equal(emailable([held]).length, 0, "held, so not emailable");

  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: held.listingKey }, OWNER)).status, 200);
  const sent = must(rowFor(await runRows(root), REQ_1, FLEX));
  assert.equal(sent.sizeHold, undefined, "no hold once confirmed");
  assert.deepEqual(sent.sizeFlex, { by: OWNER, at: NOW.toISOString() });
  assert.match(sent.reason, /the client is confirmed flexible on size$/);
  assert.equal(emailable([sent]).length, 1, "confirmed, so emailable");

  const cleared = await flexRoute(root, { requestId: REQ_1, listingKey: held.listingKey, clear: true }, OWNER);
  assert.deepEqual(cleared, { status: 200, body: { requestId: REQ_1, listingKey: held.listingKey, flexible: false, changed: true } });
  const back = must(rowFor(await runRows(root), REQ_1, FLEX));
  assert.equal(back.sizeHold?.kind, "flex", "clearing puts the hold back");
  assert.equal(back.sizeFlex, undefined);
  assert.equal(emailable([back]).length, 0);
});

test("a confirm is per ask: another request's flex hold stays held, and an unknown size is never cleared by it", async () => {
  const root = seeded();
  const pairs = await runRows(root);
  const flex = must(rowFor(pairs, REQ_1, FLEX));
  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey }, OWNER)).status, 200);
  const after = await runRows(root);
  assert.equal(must(rowFor(after, REQ_2, FLEX)).sizeHold?.kind, "flex", "the other request is still held");
  const unknown = must(rowFor(after, REQ_1, VERIFY));
  assert.equal(unknown.sizeHold, undefined, "still not held");
  assert.equal(unknown.sizeUnknown?.points, 5, "the unknown size stays on the same ask");
  assert.equal(unknown.sizeFlex, undefined, "and is not a flex confirm");
  assert.deepEqual(emailable(after.filter((p) => p.ask.postId === REQ_2)).map((p) => p.listing.title), [FITS, VERIFY], "the unknown-size flat is not held, so it is emailable (scored lower)");
});

test("the alert path: a still-held row is never alerted or sent; once confirmed it is an alert", async () => {
  const root = seeded();
  // Sending switched on and the Resend key set (a fake value), with the transport faked: a held row must not reach it.
  const env = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", RESEND_API_KEY: "re_test_fake_key_only" };
  const flex = must(rowFor(await runRows(root), REQ_1, FLEX));
  const held = await loadAutoMatchAlerts({ env, root, seam: SEAM, areas: AREAS, now: NOW });
  assert.equal(held.alerts.some((a) => a.requestId === REQ_1 && a.listingKey === flex.listingKey), false, "a held pair is not an alert");
  assert.equal(held.plan.send.some((a) => a.requestId === REQ_1 && a.listingKey === flex.listingKey), false, "nor queued to send");

  const calls: string[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    calls.push(String(init.body ?? ""));
    return new Response(JSON.stringify({ id: "test-send" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  await syncAutoMatchAlerts({ env, root, seam: SEAM, areas: AREAS, now: NOW, fetch });
  assert.equal(calls.some((body) => body.includes("flex-flat") || body.includes("verify-flat")), false, "no send mentions a still-held listing");

  assert.equal((await flexRoute(root, { requestId: REQ_1, listingKey: flex.listingKey }, OWNER)).status, 200);
  const confirmed = await loadAutoMatchAlerts({ env, root, seam: SEAM, areas: AREAS, now: NOW });
  assert.equal(confirmed.alerts.some((a) => a.requestId === REQ_1 && a.listingKey === flex.listingKey), true, "once confirmed it is an alert");
});
