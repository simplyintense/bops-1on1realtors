import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { areSiblingListings, CROSS_SENDER_MIN_SIMILARITY, CROSS_SENDER_MIN_TEXT, sameRequestAcrossSenders, sameRequestForAlert, siblingStem } from "../flow/alert-dedupe.ts";
import { digestRows, foldedAlertSiblings } from "../flow/admin-digest.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { alertTextFromHtml, buildAutoMatchAlerts, planAlertDispatch, type AlertSentRow } from "../flow/automatch-alert.ts";
import type { LeadInput } from "../flow/automatch-leads.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { demandIdentityOf } from "../flow/demand-identity.ts";
import { shortListingTitle } from "../flow/listing-title.ts";
import type { StatusRow } from "../flow/match-status.ts";
import type { Listing } from "../flow/source.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { loadAutoMatchAlerts } from "../node/automatch-alert.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";

/**
 * The alert dedupe (realty/flow/alert-dedupe.ts, admin-digest.ts digestRows and foldedAlertSiblings, automatch-alert.ts): sibling
 * units of one request fold to one alert, the handled sent pair keeps its representative, cross-sender reposts of a long request
 * fold, and different people asking for the same listing stay separate. The loader (node/automatch-alert.ts loadAutoMatchAlerts) is
 * checked at the end with a fake CRM seam and a recording fetch that is never called. Invented people, 555 numbers and listings only.
 */

const NOW = new Date("2026-11-14T12:00:00.000Z");
const BASE = "https://bop.example";
const OPTS = { statuses: [] as StatusRow[], baseUrl: BASE, now: NOW };

const RID_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const RID_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

/** The sibling pair: the same building filed as two units, different areas, the same agent, price, beds, type and furnishing. */
const EAST_URL = "https://1on1realtors.com/property/sky-view-villas-ground-floor-east";
const WEST_URL = "https://1on1realtors.com/property/sky-view-villas-ground-floor-west";
const EAST_KEY = `url:${EAST_URL}`;
const WEST_KEY = `url:${WEST_URL}`;
const EAST_TITLE = "Sky View Villas, Fort George, St. James - For Sale or For Rent (Ground Floor East)";
const WEST_TITLE = "Sky View Villas, Fort George, St. James - For Sale or For Rent (Ground Floor West)";
const PHONE_1 = "+18685550101";
const PHONE_2 = "+18685550102";

/** A strong row (90) for a request on a listing. Defaults: the east unit (id 1269), the request RID_A from PHONE_1, agent 7. */
const ROW = (over: Partial<LeadInput> = {}, ask: Partial<LeadInput["ask"]> = {}, listing: Partial<LeadInput["listing"]> = {}): LeadInput => ({
  score: 90,
  reason: "Same area (Fort George), 3 beds as asked, TT$2.75m within budget, posted today",
  listingKey: EAST_KEY,
  ask: {
    postId: RID_A,
    area: "Fort George",
    beds: 3,
    budget: 2_750_000,
    currency: "TTD",
    type: "villa",
    listingType: "sale",
    lastSeenAt: "2026-11-14T10:00:00.000Z",
    postedAt: "2026-11-14T08:00:00.000Z",
    senderName: "Dana Tester",
    firm: "Test Realty Co",
    senderPhone: PHONE_1,
    ...ask,
  },
  listing: {
    id: "1269",
    title: EAST_TITLE,
    url: EAST_URL,
    price: 2_750_000,
    currency: "TTD",
    ttdEquiv: null,
    agentId: 7,
    agentName: "Dana Holder",
    area: "Fort George",
    beds: 3,
    type: "villa",
    furnishing: "furnished",
    ...listing,
  },
  ...over,
});

/** The west unit: same agent, price, beds, type and furnishing; a different area and CRM id. */
const WEST = (over: Partial<LeadInput> = {}, ask: Partial<LeadInput["ask"]> = {}): LeadInput =>
  ROW({ listingKey: WEST_KEY, ...over }, ask, { id: "1270", title: WEST_TITLE, url: WEST_URL, area: "St. James" });

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/* ---------------- Sibling units ---------------- */

test("two sibling units for one request: one alert, which names the other unit once in the text and the html", () => {
  const rows = [ROW(), WEST()];
  const alerts = buildAutoMatchAlerts(rows, OPTS);
  assert.equal(alerts.length, 1, "one request, one alert");
  assert.equal(alerts[0].listingKey, EAST_KEY, "the earlier unit (same score, lower listing id) is the one the alert is about");

  const westTitle = shortListingTitle({ title: WEST_TITLE, area: "St. James", beds: 3, type: "villa" });
  const line = alerts[0].text.split("\n").find((l) => l.startsWith("Also matches, same price and size:"));
  assert.ok(line, "the text has the Also matches line");
  assert.equal(count(alerts[0].text, westTitle), 1, "the sibling's short title is named once in the text");
  assert.equal(count(alerts[0].text, WEST_URL), 1, "the sibling's link is in the text once");
  assert.equal(count(alerts[0].html, WEST_URL), 1, "the sibling's link is in the html once");
  assert.ok(alertTextFromHtml(alerts[0].html).includes(line), "the html says the same Also matches line as the text");

  const folded = foldedAlertSiblings(rows, digestRows(rows, OPTS.statuses), OPTS.statuses);
  assert.deepEqual(folded, [{ requestId: RID_A, listingKey: WEST_KEY, listingId: "1270" }], "the other unit is recorded as folded, not emailed later");
});

test("the same siblings, but a different price, agent, beds or title stem: two alerts", () => {
  // Each variant changes exactly one attribute of the west unit from the sibling pair.
  const westWith = (listing: Partial<LeadInput["listing"]>): LeadInput => WEST({ listing: { ...WEST().listing, ...listing } });
  const variants: [string, LeadInput][] = [
    ["a different price", westWith({ price: 2_900_000 })],
    ["a different agent", westWith({ agentId: 8 })],
    ["different beds", westWith({ beds: 4 })],
    ["a different stem", westWith({ title: "Sky View Villas, Fort George, St. James - For Sale (Ground Floor West)" })],
  ];
  for (const [label, west] of variants) {
    const rows = [ROW(), west];
    assert.equal(buildAutoMatchAlerts(rows, OPTS).length, 2, `${label}: two alerts`);
    assert.deepEqual(foldedAlertSiblings(rows, digestRows(rows, OPTS.statuses), OPTS.statuses), [], `${label}: nothing folded`);
    assert.equal(areSiblingListings(ROW().listing, west.listing), false, `${label}: not siblings`);
  }
  assert.equal(areSiblingListings(ROW().listing, WEST().listing), true, "the unchanged pair is siblings");
});

test("two different requesters on sibling units: one alert per request, and two requesters on one unit: two alerts", () => {
  const twoUnits = buildAutoMatchAlerts([ROW(), WEST({}, { postId: RID_B, senderPhone: PHONE_2, senderName: "Eve Asker", firm: null })], OPTS);
  assert.equal(twoUnits.length, 2, "two requests on two sibling units: one alert each");

  const twoOnOne = buildAutoMatchAlerts([ROW(), ROW({}, { postId: RID_B, senderPhone: PHONE_2, senderName: "Eve Asker", firm: null })], OPTS);
  assert.equal(twoOnOne.length, 2, "two requesters on one listing: two alerts, no fold");
});

/* ---------------- Different people on one listing ---------------- */

test("seven different requesters on one listing still get seven alerts", () => {
  // Short, distinct texts from different numbers: none is a long repost, and no two are near-identical.
  const texts = [
    "Need a 3 bed townhouse in Maraval for my family, budget around TT$4.3m, viewing this week please",
    "Looking for a townhouse in Maraval with three rooms, my budget is TT$4.3m and I can view Saturday",
    "Hi, I am after a three bedroom place in Maraval, up to TT$4.3m, prefer a quiet street, call me",
    "Family of four wants a 3 bed in Maraval around TT$4.3m, garden a must, available weekdays only",
    "Buyer here, 3 bedrooms Maraval, TT$4.3m is the top, flexible on closing, message me on WhatsApp",
    "Seeking a townhouse Maraval 3 beds, budget TT$4.3 million, pre-approved by my bank, let me know",
    "Retired couple looking in Maraval, three bedroom townhouse, TT$4.3m ceiling, no pets, thank you",
  ];
  const rows = texts.map((text, i) =>
    ROW({}, { postId: `req${String(i).padStart(21, "0")}`, senderPhone: `+186855502${String(i).padStart(2, "0")}`, senderName: `Tester ${i + 1}`, firm: null, originalText: text }),
  );
  assert.equal(buildAutoMatchAlerts(rows, OPTS).length, 7);
  assert.equal(digestRows(rows, OPTS.statuses).length, 7);
});

/* ---------------- Handled preference ---------------- */

test("a sibling unit already sent stays the representative on a rebuild; with nothing sent, the better score then the lower id wins", () => {
  const rows = [ROW(), WEST()];
  const sentWest: AlertSentRow = { requestId: RID_A, listingKey: WEST_KEY, listingId: "1270", at: NOW.toISOString(), kind: "sent" };

  const rebuilt = buildAutoMatchAlerts(rows, { ...OPTS, handled: [{ requestId: RID_A, listingKey: WEST_KEY, listingId: "1270" }] });
  assert.equal(rebuilt.length, 1);
  assert.equal(rebuilt[0].listingKey, WEST_KEY, "the sent unit stays the one the alert is about");
  const plan = planAlertDispatch(rebuilt, [sentWest], { enabled: true, sendExisting: false });
  assert.equal(plan.send.length, 0, "nothing is sent again");
  assert.equal(plan.skip.length, 1, "the sent unit is skipped");

  const withoutHandled = buildAutoMatchAlerts(rows, OPTS);
  assert.equal(planAlertDispatch(withoutHandled, [sentWest], { enabled: true, sendExisting: false }).send.length, 1, "without the handled pair, the other unit would be emailed");

  const reversed = buildAutoMatchAlerts([WEST(), ROW()], OPTS);
  assert.equal(reversed[0].listingKey, EAST_KEY, "same score: the lower listing id wins, whatever the row order");

  const betterScore = buildAutoMatchAlerts([ROW({ score: 85 }), WEST({ score: 90 })], OPTS);
  assert.equal(betterScore[0].listingKey, WEST_KEY, "nothing sent: the better score wins");
});

/* ---------------- Cross-sender repost ---------------- */

/** An invented brief of 83 distinct words. The near variant changes 10 of them (word similarity about 0.78); the far one changes 16 (about 0.68). */
const BRIEF =
  "Looking for a client who wants to buy a three bedroom townhouse in Maraval with a budget around TT$4.3 million. The client would like a small private garden, covered parking for two cars, a quiet street away from the main road and a kitchen that has been updated in the last few years. They are a first time buyer with a stable income, they are flexible on the completion date and they would like to view suitable properties this month. Please send the listings that fit with the asking price, the floor area, the number of bathrooms and the name of the agent handling each one so the client can call them directly and arrange a viewing at a convenient time.";
const NEAR_BRIEF =
  "Looking for a client who wants to buy a three bedroom townhouse in Maraval with a budget around TT$4.3 million. The client would like a spacious gated pool, shaded parking for two cars, a calm avenue away from the main road and a laundry that has been updated in the last few years. They are a first time buyer with a salaried income, they are available on the completion date and they would like to view matching properties this month. Please send the listings that fit with the asking price, the floor area, the number of bathrooms and the name of the agent handling each one so the client can call them directly and arrange a viewing at a convenient time.";
const FAR_BRIEF =
  "Looking for a client who wants to buy a three bedroom townhouse in Maraval with a budget around TT$4.3 million. The client would like a spacious gated pool, shaded parking for two vehicles, a calm avenue away from the busy highway and a laundry that has been renovated in the last few months. They are a first time buyer with a salaried income, they are available on the closing date and they would like to view matching properties this month. Please send the listings that fit with the asking price, the floor area, the number of bathrooms and the name of the agent handling each one so the client can call them directly and arrange a viewing at a convenient time.";
const SHORT_TEXT = "Looking for a 3 bed townhouse in Maraval, budget TT$4.3m, call me please";

const REPOST = (over: Partial<LeadInput["ask"]>, text: string | null): LeadInput =>
  ROW({}, { postId: RID_B, senderPhone: PHONE_2, senderName: "Eve Asker", firm: "Other Realty Co", originalText: text, ...over });
const FIRST = (text: string | null): LeadInput => ROW({}, { originalText: text });

test("a long request reposted by a second broker (different phone, ~0.78 similar text, same facts) is one alert", () => {
  const rows = [FIRST(BRIEF), REPOST({}, NEAR_BRIEF)];
  assert.equal(buildAutoMatchAlerts(rows, OPTS).length, 1);
  assert.equal(foldedAlertSiblings(rows, digestRows(rows, OPTS.statuses), OPTS.statuses).length, 1, "the repost is recorded as folded");
});

test("the same repost with a short text (under 200 characters) is two alerts", () => {
  assert.ok(SHORT_TEXT.length < CROSS_SENDER_MIN_TEXT);
  assert.equal(buildAutoMatchAlerts([FIRST(SHORT_TEXT), REPOST({}, SHORT_TEXT)], OPTS).length, 2);
});

test("a long repost with different facts (the budget differs) is two alerts", () => {
  assert.equal(buildAutoMatchAlerts([FIRST(BRIEF), REPOST({ budget: 2_000_000 }, NEAR_BRIEF)], OPTS).length, 2);
});

test("a long repost whose word similarity is below 0.7 is two alerts", () => {
  assert.ok(CROSS_SENDER_MIN_SIMILARITY === 0.7);
  assert.equal(buildAutoMatchAlerts([FIRST(BRIEF), REPOST({}, FAR_BRIEF)], OPTS).length, 2);
});

test("sameRequestForAlert: the cross-sender rule holds only for the same ask, long text, and similar words", () => {
  const a = demandIdentityOf({ area: "Maraval", development: null, beds: 3, price: 4_300_000, currency: "TTD", type: "townhouse", listingType: "sale", category: null, bedsMax: null }, { sender: PHONE_1, text: BRIEF, at: NOW.toISOString() });
  const nearSame = demandIdentityOf(a, { sender: PHONE_2, text: NEAR_BRIEF, at: NOW.toISOString() });
  const farSame = demandIdentityOf(a, { sender: PHONE_2, text: FAR_BRIEF, at: NOW.toISOString() });
  assert.equal(sameRequestForAlert(a, nearSame), true);
  assert.equal(sameRequestForAlert(a, farSame), false);
  assert.equal(sameRequestAcrossSenders(a, nearSame), true);
  assert.equal(sameRequestAcrossSenders(a, farSame), false);
});

/* ---------------- The sibling stem and the sibling test ---------------- */

test("siblingStem: a dash vs a hyphen, and the floor, the compass word and the unit number, give the same stem", () => {
  assert.equal(siblingStem(EAST_TITLE), siblingStem(WEST_TITLE));
  assert.equal(siblingStem("Sky View Villas — Fort George (Ground Floor East)"), siblingStem("Sky View Villas - Fort George (Ground Floor West)"));
  assert.equal(siblingStem("Palm Court, Unit 4 - 3 Bed"), siblingStem("Palm Court, Unit 9 - 3 Bed"));
  assert.notEqual(siblingStem("Palm Court Villas"), siblingStem("Palm Court Townhouses"));
});

test("areSiblingListings: the same ids are not siblings; a missing id, price or beds is not either", () => {
  const e = ROW().listing;
  assert.equal(areSiblingListings(e, { ...e }), false, "the same id");
  assert.equal(areSiblingListings(e, { ...WEST().listing, id: undefined }), false, "no id");
  assert.equal(areSiblingListings(e, { ...WEST().listing, beds: null }), false, "no beds");
  assert.equal(areSiblingListings(e, { ...WEST().listing, ttdEquiv: 2_750_000, price: 1_000 }), true, "the TTD equivalent is the price compared");
});

/* ---------------- digestRows output shape ---------------- */

test("a row without siblings is returned as the same object, and a row with siblings is a copy", () => {
  const solo = ROW();
  const rows = [solo, ROW({ listingKey: "url:https://1on1realtors.com/property/other", score: 80 }, {}, { id: "2001", title: "Other House", url: "https://1on1realtors.com/property/other", agentId: 9, price: 1_000_000, beds: 2 })];
  const out = digestRows(rows, OPTS.statuses);
  assert.equal(out.length, 2);
  assert.equal(out[0], solo, "no siblings: the same object");
  assert.equal(out[0].siblings, undefined);

  const withSibs = digestRows([ROW(), WEST()], OPTS.statuses);
  assert.equal(withSibs.length, 1);
  assert.notEqual(withSibs[0], WEST());
  assert.equal(withSibs[0].siblings?.length, 1);
  assert.equal(withSibs[0].siblings?.[0].url, WEST_URL);
});

/* ---------------- The loader: sibling units, the sent log, and no send ---------------- */

const LOAD_NOW = new Date("2026-11-14T12:00:00.000Z");
const LIVE_ENV = { AUTOMATCH_ALERT_ENABLED: "1", AUTOMATCH_ALERT_SEND_EXISTING: "1", RESEND_API_KEY: "re_test_fake_key_only" };
const ASK_ID = "msg-sibling-dedupe-1";
const REQ = requestIdOf(ASK_ID);
const AREAS = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }]);
const LOAD_AGENTS: SeamAgent[] = [{ id: 7, name: "Dana Holder", email: "dana@1on1.example", phone: null }];

/** One unit of the Sky View Villas pair as the CRM lists it: the same agent, price, beds, type and furnishing. */
function siblingListing(id: string, unit: "East" | "West"): Listing {
  return {
    id,
    title: `Sky View Villas, Westmoorings - For Sale or For Rent (Ground Floor ${unit})`,
    listingType: "sale",
    area: "Westmoorings",
    price: 2_750_000,
    currency: "TTD",
    beds: 3,
    baths: 2,
    agentId: 7,
    status: "active",
    url: `https://1on1realtors.com/property/sky-view-villas-ground-floor-${unit.toLowerCase()}`,
    furnishing: "furnished",
  };
}

const SEAM: CrmSeam = {
  connected: true,
  async listings() {
    return { status: "ok", listings: [siblingListing("1269", "East"), siblingListing("1270", "West")] };
  },
  async agents() {
    return LOAD_AGENTS;
  },
};

/** One buyer's request for a 3-bed sale villa in Westmoorings at TT$2.75m: it matches both units. Invented names and a 555 number. */
function seededSiblingRequest(): string {
  const root = mkdtempSync(join(tmpdir(), "alert-sibling-dedupe-"));
  const demand = {
    messageId: ASK_ID,
    chatId: "chat-sibling-dedupe@g.us",
    groupName: "Test Group A",
    sentAt: "2026-11-14T08:00:00.000Z",
    category: "buyer_request",
    senderPhone: "+18685550199",
    senderName: "Test Buyer",
    area: "Westmoorings",
    price: 2_750_000,
    currency: "TTD",
    beds: 3,
    type: "villa",
    listingType: "sale",
    originalText: "Looking to buy a 3 bed villa in Westmoorings, around TT$2.75m",
  };
  writeFileSync(join(root, "demand.jsonl"), JSON.stringify(demand) + "\n");
  return root;
}

test("loadAutoMatchAlerts: one request on two sibling units plans one send and records the other unit; once the first is sent, nothing is sent", async () => {
  const root = seededSiblingRequest();
  let fetches = 0;
  const fetch: SendFetch = async () => {
    fetches++;
    throw new Error("the loader must not send");
  };
  const opts = { env: LIVE_ENV, root, seam: SEAM, areas: AREAS, now: LOAD_NOW, fetch };

  const first = await loadAutoMatchAlerts(opts);
  assert.equal(first.alerts.length, 1, "one alert for the request, not one per unit");
  assert.equal(first.plan.send.length, 1, "one send");
  assert.equal(first.plan.send[0].listingId, "1269");
  assert.deepEqual(
    first.recordSuppressed.map((r) => [r.requestId, r.listingId, r.kind]),
    [[REQ, "1270", "suppressed"]],
    "the other unit is recorded as suppressed",
  );

  // The first unit's alert has gone out: record it as sent, as the send would.
  new PeriskopeStore(root).recordAutomatchAlertSent([
    { requestId: REQ, listingKey: first.plan.send[0].listingKey, listingId: "1269", at: LOAD_NOW.toISOString(), kind: "sent" },
  ]);

  const second = await loadAutoMatchAlerts(opts);
  assert.equal(second.plan.send.length, 0, "nothing is sent again");
  assert.equal(second.plan.skip.length, 1, "the sent unit is skipped");
  assert.equal(second.plan.skip[0].listingId, "1269");
  assert.deepEqual(second.recordSuppressed.map((r) => r.listingId), ["1270"], "the new sibling is recorded as suppressed");
  assert.equal(fetches, 0, "the loader never calls fetch");
});
