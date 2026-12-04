import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GATE_COOKIE, gateConfig, makeSession } from "../../lib/gate.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { leadsView } from "../flow/automatch-leads.ts";
import { emailable } from "../flow/size-gate.ts";
import { heldForReview, REVIEW_HELD_REQUEST_IDS } from "../flow/review-holds.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun, type AutomatchRow } from "../node/automatch.ts";
import { syncAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";
import { setSizeFlex } from "../node/size-flex.ts";

/**
 * A WhatsApp post that lists several clients (flow/review-holds.ts): the stored request is held for review, shown on the desk, and never
 * emailed. Invented people, listings and 555 numbers only. The alert path runs with sending on and its transport faked; the CRM is a fake seam.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const OWNER = "owner@1on1.example";
const DANA = "dana@1on1.example"; // agent 7: holds both listings below
const GATE = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example", BOPS_OWNER_EMAILS: OWNER };
const SENDING = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", RESEND_API_KEY: "re_test_fake_key_only" };
const cfg = gateConfig(GATE);
if (!cfg || cfg === "misconfigured") throw new Error("test config");

/* ---------------- the list ---------------- */

test("the review list holds exactly the listed requests, and nothing else", () => {
  assert.equal(REVIEW_HELD_REQUEST_IDS.length, 4);
  assert.ok(REVIEW_HELD_REQUEST_IDS.every((id) => /^[0-9a-f]{24}$/.test(id)), "each is a 24-character request id");
  assert.equal(new Set(REVIEW_HELD_REQUEST_IDS).size, 4, "no duplicates");
  assert.equal(heldForReview(REVIEW_HELD_REQUEST_IDS[0]), true);
  assert.equal(heldForReview("0".repeat(24)), false);
  assert.equal(heldForReview(null), false);
  assert.equal(heldForReview(undefined), false);
  assert.equal(heldForReview("abc", ["abc"]), true, "a list can be passed in");
});

const MIXED_TEXT = "I have 2 clients: 1) buyer, 3 bed house, Maraval, 3.5M 2) tenant, 2 bed apartment, Woodbrook, 8k";
/** Client 1's house in Maraval, client 2's apartment in Woodbrook: the row takes Maraval and the house from one, 2 beds from the other. */
const MIXED_ROW = { area: "Maraval", type: "house", beds: 2, price: 3_500_000, listingType: "sale" };

/* ---------------- end to end: the alert path, the desk and the size-flex route ---------------- */

const AREAS = new MemoryAreaResolver([
  { name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] },
  { name: "Maraval", region: "North West" as const, neighbours: [] as string[] },
]);
const AGENTS: SeamAgent[] = [{ id: 7, name: "Dana Holder", email: DANA, phone: null }];

const HOUSE_TITLE = "Mixed house, Maraval";
const FLAT_TITLE = "Normal flat, Westmoorings";
const LISTINGS: Listing[] = [
  {
    id: "house",
    title: HOUSE_TITLE,
    listingType: "sale",
    area: "Maraval",
    price: 3_500_000,
    currency: "TTD",
    beds: 2,
    baths: 2,
    agentId: 7,
    status: "active",
    url: "https://1on1realtors.com/property/mixed-house",
    propertyKind: "residential_sale",
  },
  {
    id: "flat",
    title: FLAT_TITLE,
    listingType: "rent",
    area: "Westmoorings",
    price: 9_000,
    currency: "TTD",
    beds: 2,
    baths: 1,
    agentId: 7,
    status: "active",
    url: "https://1on1realtors.com/property/normal-flat",
    propertyKind: "rental",
  },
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

const MIXED_MSG = "msg-several-mixed";
const NORMAL_MSG = "msg-several-normal";
const MIXED_REQ = requestIdOf(MIXED_MSG);
const NORMAL_REQ = requestIdOf(NORMAL_MSG);
const NORMAL_TEXT = "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000";

/** A store with one mixed post (two clients, one stored row) and one ordinary single-client post, both in the same run. */
function seeded(): string {
  const root = mkdtempSync(join(tmpdir(), "several-clients-"));
  const demand = (messageId: string, senderPhone: string, row: Record<string, unknown>) => ({
    messageId,
    chatId: "chat-several@g.us",
    groupName: "Test Group A",
    sentAt: new Date(NOW.getTime() - 86_400_000).toISOString(),
    category: "buyer_request",
    senderPhone,
    senderName: "Test Renter",
    currency: "TTD",
    ...row,
  });
  writeFileSync(
    join(root, "demand.jsonl"),
    [
      demand(MIXED_MSG, "+18685550199", { area: MIXED_ROW.area, type: MIXED_ROW.type, beds: MIXED_ROW.beds, price: MIXED_ROW.price, listingType: MIXED_ROW.listingType, originalText: MIXED_TEXT }),
      demand(NORMAL_MSG, "+18685550198", { area: "Westmoorings", type: "apartment", beds: 2, price: 9_000, listingType: "rent", originalText: NORMAL_TEXT }),
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  return root;
}

const HELD = [MIXED_REQ];
const runPairs = async (root: string): Promise<AutomatchRow[]> => (await automatchRun({ env: GATE, root, seam: SEAM, areas: AREAS, now: NOW, reviewHeld: HELD })).result.pairs;

const rowOf = (pairs: AutomatchRow[], requestId: string) => pairs.find((p) => p.ask.postId === requestId);

function recordingFetch(): { fetch: SendFetch; sent: { to: string[]; subject: string; body: string }[] } {
  const sent: { to: string[]; subject: string; body: string }[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    const json = JSON.parse(String(init.body ?? "{}")) as { to?: string[]; subject?: string; text?: string };
    sent.push({ to: json.to ?? [], subject: json.subject ?? "", body: json.text ?? "" });
    return new Response(JSON.stringify({ id: `test-send-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const sizeFlexRoute = async (root: string, body: unknown, email: string | null) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (email) headers.cookie = `${GATE_COOKIE}=${await makeSession(email, cfg)}`;
  return setSizeFlex(new Request("https://bops.example/api/realty/size-flex", { method: "POST", headers, body: JSON.stringify(body) }), {
    env: GATE,
    root,
    now: () => NOW,
    seam: SEAM,
    areas: AREAS,
    reviewHeld: HELD,
  });
};

test("the mixed post is still on the desk: strong, held for review, not emailable, and its lead card says held", async () => {
  const root = seeded();
  const pairs = await runPairs(root);
  const mixed = rowOf(pairs, MIXED_REQ);
  assert.ok(mixed, "the mixed post is on the Automatch page");
  assert.equal(mixed.listing.url, "https://1on1realtors.com/property/mixed-house");
  assert.ok(mixed.score >= 75, `it would otherwise be strong (score ${mixed.score})`);
  assert.equal(mixed.sizeHold?.kind, "review");
  assert.equal(mixed.sizeHold?.text, "This post looks like it covers several clients: check which request it is before sending");
  assert.equal(emailable([mixed]).length, 0);

  const normal = rowOf(pairs, NORMAL_REQ);
  assert.ok(normal, "the ordinary post is on the page too");
  assert.equal(normal.sizeHold, undefined, "a single-client post is not held");
  assert.equal(emailable([normal]).length, 1);

  const cards = leadsView(pairs, { owner: true, agentId: null, statuses: [], firstSeen: [], now: NOW }).cards;
  const held = cards.find((c) => c.hold?.kind === "review");
  assert.ok(held, "the mixed pair has a lead card, shown as held");
  assert.equal(held.listing.url, "https://1on1realtors.com/property/mixed-house");
  assert.match(held.hold?.text ?? "", /several clients/);
});

test("the alert path: the mixed post makes no send and no sent-log row of any kind; the normal post is sent once, to the holding agent", async () => {
  const root = seeded();
  // A store with a baseline (one older suppressed row for an unrelated request) so a live tick sends a new match rather than baselining it.
  new PeriskopeStore(root).recordAutomatchAlertSent([{ requestId: requestIdOf("msg-several-baseline"), listingKey: "url:https://1on1realtors.com/property/old-listing", at: NOW.toISOString(), kind: "suppressed" }]);
  const { fetch, sent } = recordingFetch();
  await syncAutoMatchAlerts({ env: SENDING, root, seam: SEAM, areas: AREAS, now: NOW, fetch, reviewHeld: HELD });

  assert.equal(sent.length, 1, "exactly one email went out");
  assert.deepEqual(sent[0].to, [DANA], "to the holding agent");
  assert.match(sent[0].body, /1on1realtors\.com\/property\/normal-flat/);
  assert.equal(sent.some((s) => /mixed-house|Mixed house/.test(s.body + s.subject)), false, "nothing mentions the held listing");

  const store = new PeriskopeStore(root);
  const everything = [...store.automatchAlertSentRows(), ...store.softAlertSentRows()];
  assert.equal(everything.some((r) => r.requestId === MIXED_REQ), false, "no sent-log row of any kind for the mixed post");
  assert.equal(store.automatchAlertSentRows().filter((r) => r.requestId === NORMAL_REQ && r.kind === "sent").length, 1, "the normal post is recorded as sent once");
});

test("size-flex confirm on the review-held pair is refused: 409, and nothing is written", async () => {
  const root = seeded();
  const mixed = rowOf(await runPairs(root), MIXED_REQ);
  assert.ok(mixed);
  const r = await sizeFlexRoute(root, { requestId: MIXED_REQ, listingKey: mixed.listingKey }, OWNER);
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { error: "That match isn't waiting on a size confirm." });
  assert.deepEqual(new PeriskopeStore(root).sizeFlexConfirms(), []);
});
