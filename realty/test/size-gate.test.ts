import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { askOf, type AutomatchAsk, type AutomatchPair, type DemandRow, scorePair } from "../flow/automatch.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { applySizeGate, clientFlexConfirm, clientSizeAsk, emailable, type FlexConfirm, holdLabel, listingFloorSqft, sizeBand, sizeGate, SIZE_ABOUT, SIZE_FLEX, SIZE_OVER_RANGE, SIZE_OVER_SINGLE } from "../flow/size-gate.ts";
import { askedSizeLabel, sqftLabel, type Size } from "../flow/size.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun, type AutomatchRow } from "../node/automatch.ts";
import { loadAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { reportJson, sizeGateDryRun, summaryText } from "../cli/size-gate-dry-run.ts";

/**
 * The square footage gate in Auto-Match: floor area and lot size as a firm check (flow/size-gate.ts). Invented listings and people
 * only: made-up names, 555-style numbers. Nothing here sends or calls anything; the CRM seam is a fake.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const FLOOR = (min: number | null, max: number | null = null): Size => ({ min, max });

const WAREHOUSE = (over: Partial<Listing> = {}): Listing => ({
  id: "wh-1",
  title: "Warehouse, Chaguanas",
  listingType: "rent",
  area: "Chaguanas",
  price: 60_000,
  currency: "TTD",
  beds: 0,
  baths: 0,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/warehouse-chaguanas",
  propertyKind: "commercial",
  squareFeet: "24,000 sq ft",
  ...over,
});

const LAND = (over: Partial<Listing> = {}): Listing => ({
  id: "land-1",
  title: "Land, Maraval",
  listingType: "sale",
  area: "Maraval",
  price: 1_000_000,
  currency: "TTD",
  beds: 0,
  baths: 0,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/land-maraval",
  propertyKind: "land",
  ...over,
});

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-size",
  area: "Chaguanas",
  beds: null,
  budget: 90_000,
  currency: "TTD",
  type: "warehouse",
  listingType: "rent",
  lastSeenAt: ago(0),
  ...over,
});

/** The verdict's kind and text, or the verdict alone, so a test reads as the band it means. */
const bandOfGate = (ask: { floor?: Size | null; lot?: Size | null }, l: Listing) => {
  const g = sizeGate(ask, l);
  if (g.verdict === "held") return `held ${g.hold.kind}`;
  return g.verdict;
};

test("Wendy's example, rent and sale: about 20,000 sq ft warehouse, floor area, the bands", () => {
  const ask = { floor: FLOOR(20_000) };
  const cases: [number, string][] = [
    [5_000, "out"],
    [10_000, "out"],
    [15_000, "held flex"],
    [18_000, "held flex"],
    [19_000, "fits"],
    [20_000, "fits"],
    [24_000, "fits"],
    [30_000, "fits"],
    [60_000, "out"],
  ];
  for (const listingType of ["rent", "sale"] as const) {
    for (const [sqft, want] of cases) {
      const l = WAREHOUSE({ listingType, squareFeet: `${sqft.toLocaleString("en-US")} sq ft` });
      assert.equal(bandOfGate(ask, l), want, `${listingType} ${sqft} sq ft against about 20,000`);
    }
  }
});

test("a range asked, 10,000 to 25,000 sq ft: 9,800 fits, 8,000 held, 7,000 out, 25,000 and 31,000 fit, 32,000 out", () => {
  const ask = { floor: FLOOR(10_000, 25_000) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(9_800), "fits");
  assert.equal(at(8_000), "held flex");
  assert.equal(at(7_000), "out");
  assert.equal(at(25_000), "fits");
  assert.equal(at(31_000), "fits");
  assert.equal(at(32_000), "out");
});

test("a narrow range, 5,000 to 5,500 sq ft: 700 out, 6,800 fits, 7,000 out", () => {
  const ask = { floor: FLOOR(5_000, 5_500) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(700), "out");
  assert.equal(at(6_800), "fits");
  assert.equal(at(7_000), "out");
});

test("a maximum alone, up to 5,000 sq ft: 1,000 fits, 6,000 fits, 6,300 out (no lower limit)", () => {
  const ask = { floor: FLOOR(null, 5_000) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(1_000), "fits");
  assert.equal(at(6_000), "fits");
  assert.equal(at(6_300), "out");
});

test("the band's boundaries: the constants give 95%, 75%, the range cap (+25%) and the single cap (+50%)", () => {
  assert.equal(SIZE_ABOUT, 0.05);
  assert.equal(SIZE_FLEX, 0.25);
  assert.equal(SIZE_OVER_RANGE, 0.25);
  assert.equal(SIZE_OVER_SINGLE, 0.5);
  assert.equal(sizeBand(19_000, FLOOR(20_000)), "fits", "exactly 95% fits");
  assert.equal(sizeBand(18_999, FLOOR(20_000)), "flex");
  assert.equal(sizeBand(15_000, FLOOR(20_000)), "flex", "exactly 75% is flexible, not out");
  assert.equal(sizeBand(14_999, FLOOR(20_000)), "under");
  assert.equal(sizeBand(30_000, FLOOR(20_000)), "fits", "exactly 150% of a single figure is still a fit");
  assert.equal(sizeBand(30_001, FLOOR(20_000)), "over");
  assert.equal(sizeBand(31_250, FLOOR(10_000, 25_000)), "fits", "exactly 125% of a range's top is still a fit");
  assert.equal(sizeBand(31_251, FLOOR(10_000, 25_000)), "over");
});

test("a warehouse with only a lot figure (no floor area) is held for verification, not sent", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000 }));
  assert.equal(g.verdict, "held");
  assert.equal(g.verdict === "held" && g.hold.kind, "verify");
  assert.match(g.verdict === "held" ? g.hold.text : "", /^Only the land area is listed \(40,000 sq ft\)/);
  assert.match(g.verdict === "held" ? g.hold.text : "", /verify the floor area before sending/);
});

test("a commercial listing whose floor area equals its land figure is held for verification", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: "20,000 sq ft", lotSqft: 20_000 }));
  assert.equal(g.verdict, "held");
  assert.equal(g.verdict === "held" && g.hold.kind, "verify");
  assert.match(g.verdict === "held" ? g.hold.text : "", /Floor area unclear \(same figure as the land/);
  // Within 1% counts as the same figure; 5% apart is not.
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "20,100 sq ft", lotSqft: 20_000 })).verdict, "held");
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "21,000 sq ft", lotSqft: 20_000 })).verdict, "fits");
  // A residential listing is not held for this (only commercial and land listings are).
  assert.equal(sizeGate(ask, WAREHOUSE({ propertyKind: "rental", squareFeet: "20,000 sq ft", lotSqft: 20_000 })).verdict, "fits");
});

test("a floor area that is empty or unparseable is held for verification", () => {
  const ask = { floor: FLOOR(20_000) };
  for (const squareFeet of ["", "approx. big", null, undefined]) {
    const g = sizeGate(ask, WAREHOUSE({ squareFeet: squareFeet as string | null | undefined }));
    assert.equal(g.verdict === "held" && g.hold.kind, "verify", `squareFeet ${JSON.stringify(squareFeet)}`);
    assert.match(g.verdict === "held" ? g.hold.text : "", /Floor area not listed: verify it before sending/);
  }
  assert.equal(listingFloorSqft({ squareFeet: "" }), null);
  assert.equal(listingFloorSqft({ squareFeet: "approx. big" }), null);
  assert.equal(listingFloorSqft({ squareFeet: "up to 3,000 sq ft" }), 3_000, "a maximum alone reads as the figure");
  assert.equal(listingFloorSqft({ squareFeet: 2_500 }), 2_500, "a bare number in the CRM's square feet field is sq ft");
});

test("a land ask (lot, 1 acre or more) against a land listing: 30,000 out, 40,000 held flex, no lot listed held for verification", () => {
  const ask = { lot: FLOOR(43_560) };
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 30_000 })), "out");
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 40_000 })), "held flex");
  const none = sizeGate(ask, LAND({ lotSqft: null }));
  assert.equal(none.verdict === "held" && none.hold.kind, "verify");
  assert.match(none.verdict === "held" ? none.hold.text : "", /Lot size not listed: verify it before sending/);
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 43_560 })), "fits");
});

test("the lot's sentence says lot and names the figures as they read: 'X lot is N% under the Y asked'", () => {
  const g = sizeGate({ lot: FLOOR(43_560) }, LAND({ lotSqft: 40_000 }));
  assert.equal(g.verdict, "held");
  assert.equal(g.verdict === "held" ? g.hold.text : "", "0.92 acres is 8% under the 1 acre or more asked: confirm the client can go smaller before sending");
});

test("the floor area sentences read as staff expect: fits, held flex, too small, far bigger", () => {
  const ask = { floor: FLOOR(20_000) };
  const fit = sizeGate(ask, WAREHOUSE({ squareFeet: "20,000 sq ft" }));
  assert.deepEqual(fit, { verdict: "fits", text: "20,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  const flex = sizeGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft" }));
  assert.deepEqual(flex, {
    verdict: "held",
    hold: { kind: "flex", text: "18,000 sq ft is 10% under the 20,000 sq ft or more asked: confirm the client can go smaller before sending" },
  });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "10,000 sq ft" })), { verdict: "out", text: "10,000 sq ft is too small for the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "60,000 sq ft" })), { verdict: "out", text: "60,000 sq ft is far bigger than the 20,000 sq ft or more asked" });
});

test("no size asked: verdict none, and the pair is untouched by the gate (score and reason as before)", async () => {
  assert.deepEqual(sizeGate({}, WAREHOUSE()), { verdict: "none" });
  assert.deepEqual(sizeGate({ floor: null, lot: null }, WAREHOUSE()), { verdict: "none" });
  const ask = ASK({ id: "no-size" });
  const listing = WAREHOUSE({ squareFeet: "5,000 sq ft" });
  const before: AutomatchPair = { ...scorePair(ask, listing, { areaRelation: "same", now: NOW }), ask, listing, areaRelation: "same" };
  const after = applySizeGate([before]);
  assert.equal(after.length, 1, "a pair with no size asked is never dropped");
  assert.deepEqual(after[0], before, "score, reason and parts are byte-identical to before the gate");
});

test("the floor dimension wins when the ask names both a floor area and a lot size", () => {
  const g = sizeGate({ floor: FLOOR(20_000), lot: FLOOR(43_560) }, WAREHOUSE({ squareFeet: "24,000 sq ft", lotSqft: 1_000 }));
  assert.equal(g.verdict, "fits", "the lot (1,000 sq ft against 1 acre) is not what is checked when the floor is named");
});

test("applySizeGate: an out pair is dropped, a held pair is marked with its hold and the text in its reason, a fit gets its sentence, none is untouched", () => {
  const ask = (id: string, floor: Size | null) => ASK({ id, floor: floor ?? undefined });
  const score = (a: AutomatchAsk, l: Listing): AutomatchPair => ({ ...scorePair(a, l, { areaRelation: "same", now: NOW }), ask: a, listing: l, areaRelation: "same" });
  const out = score(ask("out", FLOOR(20_000)), WAREHOUSE({ id: "o", squareFeet: "5,000 sq ft" }));
  const held = score(ask("held", FLOOR(20_000)), WAREHOUSE({ id: "h", squareFeet: "18,000 sq ft" }));
  const fits = score(ask("fits", FLOOR(20_000)), WAREHOUSE({ id: "f", squareFeet: "24,000 sq ft" }));
  const none = score(ask("none", null), WAREHOUSE({ id: "n", squareFeet: "5,000 sq ft" }));
  const originalReason = none.reason;
  const got = applySizeGate([out, held, fits, none]);
  assert.deepEqual(got.map((p) => p.ask.id), ["held", "fits", "none"], "the out pair is dropped; the others keep their order");
  assert.equal(got[0].sizeHold?.kind, "flex");
  assert.ok(got[0].reason.endsWith(got[0].sizeHold?.text ?? "x"), "the held sentence is the end of the reason");
  assert.equal(got[1].sizeHold, undefined);
  assert.ok(got[1].reason.endsWith("24,000 sq ft floor area fits the 20,000 sq ft or more asked"));
  assert.equal(got[2], none, "a pair with no size asked is passed through as it was");
  assert.equal(got[2].reason, originalReason);
  assert.equal(got[0].score, held.score, "the gate never changes a score");
  assert.deepEqual(emailable(got).map((p) => p.ask.id), ["fits", "none"], "a held pair is never emailable");
});

test("askOf carries the floor area from floorSqftMin and floorSqftMax, read like the lot; no floor means no floor key", () => {
  const row = (over: Partial<DemandRow>): DemandRow => ({
    id: "demand-1",
    area: "Chaguanas",
    development: null,
    beds: null,
    price: 90_000,
    currency: "TTD",
    type: "warehouse",
    listingType: "rent",
    lastSentAt: ago(0),
    ...over,
  });
  const withFloor = askOf(row({ floorSqftMin: 20_000, floorSqftMax: null }));
  assert.deepEqual(withFloor?.floor, { min: 20_000, max: null });
  assert.deepEqual(askOf(row({ floorSqftMin: null, floorSqftMax: 5_000 }))?.floor, { min: null, max: 5_000 });
  assert.equal(askOf(row({}))?.floor, undefined, "nothing asked: no floor on the ask");
  assert.equal(askOf(row({ floorSqftMin: 20_000 }))?.lot, undefined, "a floor is not read as a lot");
});

const SEEDS = [{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }, { name: "Chaguanas", region: "Central" as const }];
const AREAS = new MemoryAreaResolver(SEEDS);
const OWNER_AGENT: SeamAgent = { id: 7, name: "Dana Holder", email: "dana@1on1.example", phone: null };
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
  url: "https://1on1realtors.com/property/test-flat-westmoorings",
  propertyKind: "rental",
  ...over,
});

function storeRoot(rows: Record<string, unknown>[]): string {
  const root = mkdtempSync(join(tmpdir(), "size-gate-"));
  writeFileSync(join(root, "demand.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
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

test("the alert path: a strong pair held for size is never turned into an agent alert; the same pair without the gate is", async () => {
  // A strong 2-bed rental in Westmoorings asking for about 1,000 sq ft. Three listings: one with no floor area listed (held for
  // verification), one at 1,000 sq ft (fits, so it is alerted), one at 5,000 sq ft (far too big, dropped).
  const root = storeRoot([
    {
      messageId: "msg-size-1",
      chatId: "chat-test@g.us",
      groupName: "Test Group A",
      sentAt: ago(1),
      category: "buyer_request",
      senderPhone: "+18685550199",
      senderName: "Test Renter",
      area: "Westmoorings",
      price: 9_000,
      currency: "TTD",
      beds: 2,
      type: "apartment",
      listingType: "rent",
      originalText: "Looking to rent a 2 bed apartment in Westmoorings, 1,000 sq ft, up to TT$9,000",
    },
  ]);
  const listings = [
    FLAT({ id: "no-size", title: "No size flat, Westmoorings", url: "https://1on1realtors.com/property/no-size" }),
    FLAT({ id: "fits", title: "Fits flat, Westmoorings", url: "https://1on1realtors.com/property/fits", squareFeet: "1,000 sq ft" }),
    FLAT({ id: "big", title: "Big flat, Westmoorings", url: "https://1on1realtors.com/property/big", squareFeet: "5,000 sq ft" }),
  ];
  const seam = fakeSeam(listings, [OWNER_AGENT]);
  const env = { BOPS_PUBLIC_URL: "https://bops.example" };

  const gated = await automatchRun({ env, root, seam, areas: AREAS, now: NOW });
  assert.deepEqual(gated.result.pairs.map((p: AutomatchRow) => p.listing.title).sort(), ["Fits flat, Westmoorings", "No size flat, Westmoorings"], "the far-too-big listing is gone from the desk");
  const held = gated.result.pairs.find((p: AutomatchRow) => p.listing.title === "No size flat, Westmoorings");
  assert.equal(held?.sizeHold?.kind, "verify", "the listing with no floor area stays on the desk, marked held");

  const alertsGated = await loadAutoMatchAlerts({ env, root, seam, areas: AREAS, now: NOW });
  const titles = alertsGated.alerts.map((a) => a.listingTitle);
  assert.deepEqual(titles, ["Fits, Westmoorings, 2-bed apartment"], "only the fitting listing is alerted: the held one is never emailed");

  const ungated = await automatchRun({ env, root, seam, areas: AREAS, now: NOW, sizeGate: false });
  assert.equal(ungated.result.pairs.length, 3, "with the gate off (the dry run), all three pairs are there, unmarked");
  assert.ok(ungated.result.pairs.every((p: AutomatchRow) => p.sizeHold === undefined));
});

test("the asked size's wording: a single figure is 'or more', a maximum is 'up to', a range is 'to'; a floor area stays in sq ft, a lot may read in acres", () => {
  assert.equal(askedSizeLabel(FLOOR(20_000), sqftLabel), "20,000 sq ft or more");
  assert.equal(askedSizeLabel(FLOOR(null, 5_000), sqftLabel), "up to 5,000 sq ft");
  assert.equal(askedSizeLabel(FLOOR(10_000, 25_000), sqftLabel), "10,000 sq ft to 25,000 sq ft");
  assert.equal(askedSizeLabel(FLOOR(43_560)), "1 acre or more", "the lot's default wording reads in acres, as lotFit does");
});

test("the dry run compares the gate off and on: the excluded and held counts, the strong pairs not emailed, and no contact details printed", async () => {
  const root = storeRoot([
    {
      messageId: "msg-dry-1",
      chatId: "chat-test@g.us",
      groupName: "Test Group A",
      sentAt: ago(1),
      category: "buyer_request",
      senderPhone: "+18685550199",
      senderName: "Test Renter",
      area: "Westmoorings",
      price: 9_000,
      currency: "TTD",
      beds: 2,
      type: "apartment",
      listingType: "rent",
      originalText: "Looking to rent a 2 bed apartment in Westmoorings, 1,000 sq ft, up to TT$9,000",
    },
  ]);
  const listings = [
    FLAT({ id: "no-size", title: "No size flat, Westmoorings", url: "https://1on1realtors.com/property/no-size" }),
    FLAT({ id: "fits", title: "Fits flat, Westmoorings", url: "https://1on1realtors.com/property/fits", squareFeet: "1,000 sq ft" }),
    FLAT({ id: "big", title: "Big flat, Westmoorings", url: "https://1on1realtors.com/property/big", squareFeet: "5,000 sq ft" }),
  ];
  const seam = fakeSeam(listings, [OWNER_AGENT]);
  const first = await sizeGateDryRun({ root, seam, areas: AREAS });
  assert.deepEqual(first.before, { strong: 3, fair: 0 }, "the gate off: all three pairs");
  assert.deepEqual(first.after, { strong: 2, fair: 0 }, "the gate on: the far-too-big one is gone");
  assert.equal(first.byBand.strong["excluded over"], 1);
  assert.equal(first.byBand.strong["held verify"], 1);
  assert.equal(first.byBand.strong.unchanged, 1);
  assert.equal(first.strongNotEmailed, 2, "the excluded and the held pairs would not be emailed");
  assert.equal(first.sample.length, 2, "the changed pairs, up to the sample size");

  const askId = first.compared[0].ask.id;
  const second = await sizeGateDryRun({ root, seam, areas: AREAS, asks: [askId] });
  assert.equal(second.asks[askId].length, 3, "every before pair of the asked ask");

  const printed = summaryText(second) + JSON.stringify(reportJson(second));
  for (const secret of ["+18685550199", "Test Renter", "dana@1on1.example", "Dana Holder", "Test Group A", "chat-test"]) {
    assert.equal(printed.includes(secret), false, `the dry run never prints ${secret}`);
  }
  assert.match(summaryText(second), /excluded 1 \(under 0, over 1\), held flex 0, held to verify 1, unchanged 1/);
});

/** A scored pair for one ask (a 20,000 sq ft warehouse ask, the id given) against one listing, as applySizeGate reads it. */
const flexPair = (askId: string, listing: Listing, over: Partial<AutomatchAsk> = {}): AutomatchPair => {
  const ask = ASK({ id: askId, floor: FLOOR(20_000), ...over });
  return { ...scorePair(ask, listing, { areaRelation: "same", now: NOW }), ask, listing, areaRelation: "same" };
};
const CONFIRM: FlexConfirm = { by: "Test Agent", at: "2026-12-02T09:00:00.000Z" };
const confirmAll = { flexConfirmed: () => CONFIRM };

test("Wendy's flex example: 18,000 and 15,000 sq ft against a 20,000 sq ft ask are held; with the confirm they are sent, with sizeFlex and a note", () => {
  const pairs = [flexPair("a", WAREHOUSE({ id: "w18", squareFeet: "18,000 sq ft" })), flexPair("a", WAREHOUSE({ id: "w15", squareFeet: "15,000 sq ft" }))];
  const held = applySizeGate(pairs);
  assert.deepEqual(held.map((p) => p.sizeHold?.kind), ["flex", "flex"], "held without a confirm");
  assert.equal(emailable(held).length, 0, "neither is emailable yet");

  const sent = applySizeGate(pairs, confirmAll);
  assert.deepEqual(sent.map((p) => p.listing.id), ["w18", "w15"]);
  assert.deepEqual(sent.map((p) => p.sizeHold), [undefined, undefined], "no hold once confirmed");
  assert.deepEqual(sent.map((p) => p.sizeFlex), [CONFIRM, CONFIRM]);
  assert.ok(sent[0].reason.endsWith("18,000 sq ft is 10% under the 20,000 sq ft or more asked; the client is confirmed flexible on size"), sent[0].reason);
  assert.ok(sent[1].reason.endsWith("15,000 sq ft is 25% under the 20,000 sq ft or more asked; the client is confirmed flexible on size"), sent[1].reason);
  assert.equal(emailable(sent).length, 2, "confirmed pairs are emailable");
  assert.equal(sent[0].score, pairs[0].score, "the confirm never changes a score");
});

test("a 14,000 sq ft listing stays out even when the agent confirms flexibility", () => {
  assert.deepEqual(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "14,000 sq ft" }))], confirmAll), []);
});

test("a land-only listing stays held for verification even when confirmed", () => {
  const got = applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000 }))], confirmAll);
  assert.equal(got.length, 1);
  assert.equal(got[0].sizeHold?.kind, "verify");
  assert.equal(got[0].sizeFlex, undefined);
  assert.equal(emailable(got).length, 0);
});

test("a use hold stays even when the size is confirmed flexible", () => {
  const got = applySizeGate([flexPair("a", WAREHOUSE({ title: "Commercial unit, Chaguanas", squareFeet: "18,000 sq ft" }))], confirmAll);
  assert.equal(got.length, 1);
  assert.equal(got[0].sizeHold?.kind, "use");
  assert.equal(got[0].sizeFlex, undefined);
  assert.equal(emailable(got).length, 0);
});

test("a warehouse ask is dropped when the listing is office space, whatever its size", () => {
  const got = applySizeGate([flexPair("a", WAREHOUSE({ style: "office-space", title: "Edward St, Port of Spain", squareFeet: "20,000 sq ft" }))]);
  assert.deepEqual(got, []);
});

test("emailable keeps a confirmed flex pair and drops the unconfirmed one (the confirm is per ask)", () => {
  const pairs = [
    flexPair("confirmed", WAREHOUSE({ id: "c", squareFeet: "18,000 sq ft" })),
    flexPair("unconfirmed", WAREHOUSE({ id: "u", squareFeet: "18,000 sq ft" })),
    flexPair("fits", WAREHOUSE({ id: "f", squareFeet: "24,000 sq ft" })),
  ];
  const got = applySizeGate(pairs, { flexConfirmed: (askId) => (askId === "confirmed" ? CONFIRM : undefined) });
  assert.deepEqual(emailable(got).map((p) => p.listing.id), ["c", "f"]);
});

test("holdLabel names the use hold 'Held: confirm the kind of space'; the others keep their wording", () => {
  assert.equal(holdLabel({ kind: "use", text: "" }), "Held: confirm the kind of space");
  assert.equal(holdLabel({ kind: "flex", text: "" }), "Held: confirm size flexibility");
  assert.equal(holdLabel({ kind: "verify", text: "" }), "Held: verify floor area");
});

/* ---------------- the CRM's floor-or-land marker (size_basis) ---------------- */

test("marker land: the squareFeet figure is the land, so the floor is held for verification with the land wording, and is never a floor", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: "24,000 sq ft", sizeBasis: "land" }));
  assert.equal(g.verdict === "held" && g.hold.kind, "verify");
  assert.equal(g.verdict === "held" ? g.hold.text : "", "Only the land area is listed (24,000 sq ft): verify the floor area before sending");
  assert.equal(listingFloorSqft({ squareFeet: "24,000 sq ft", sizeBasis: "land" }), null);
  // No figure to call land: the old wording for a missing floor area, with the lot if there is one.
  const noFigure = sizeGate(ask, WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000, sizeBasis: "land" }));
  assert.equal(noFigure.verdict === "held" ? noFigure.hold.text : "", "Only the land area is listed (40,000 sq ft): verify the floor area before sending");
});

test("marker unclear (the column's default): every floor ask is held for verification, whatever the figure", () => {
  const ask = { floor: FLOOR(20_000) };
  for (const squareFeet of ["20,000 sq ft", "5,000 sq ft", undefined]) {
    const g = sizeGate(ask, WAREHOUSE({ squareFeet, sizeBasis: "unclear" }));
    assert.equal(g.verdict === "held" && g.hold.kind, "verify", String(squareFeet));
    assert.equal(g.verdict === "held" ? g.hold.text : "", "Floor area unclear: verify before sending", String(squareFeet));
  }
  assert.equal(listingFloorSqft({ squareFeet: "20,000 sq ft", sizeBasis: "unclear" }), null);
});

test("marker floor: the figure is trusted, so the same-figure-as-land guess is skipped; no marker reads as before", () => {
  const ask = { floor: FLOOR(20_000) };
  const same = { squareFeet: "20,000 sq ft", lotSqft: 20_000 };
  assert.equal(bandOfGate(ask, WAREHOUSE(same)), "held verify", "unmarked, the same figure for floor and land is held");
  assert.equal(bandOfGate(ask, WAREHOUSE({ ...same, sizeBasis: "floor" })), "fits", "marked floor, it is trusted");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft", sizeBasis: "floor" })), "held flex");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft", sizeBasis: null })), "held flex", "a null marker is no marker");
  assert.equal(listingFloorSqft({ squareFeet: "18,000 sq ft", sizeBasis: "floor" }), 18_000);
});

test("a marker never changes the lot dimension", () => {
  const ask = { lot: FLOOR(43_560) };
  for (const sizeBasis of ["land", "unclear", "floor", null, undefined] as const) {
    assert.equal(bandOfGate(ask, LAND({ lotSqft: 40_000, sizeBasis })), "held flex", String(sizeBasis));
    assert.equal(bandOfGate(ask, LAND({ lotSqft: 30_000, sizeBasis })), "out", String(sizeBasis));
  }
});

/* ---------------- the CRM client's size ask and confirm (pure) ---------------- */

test("clientSizeAsk: a floor ask in sq ft, a land ask in acres (converted), a missing area type as floor, the legacy minimum alone, none", () => {
  const base = { sizeMin: null, sizeMax: null, sizeUnit: null, sizeAreaType: null, squareFeetMin: null };
  assert.deepEqual(clientSizeAsk({ ...base, sizeMin: 20_000, sizeUnit: "sq_ft", sizeAreaType: "floor" }), { floor: { min: 20_000, max: null } });
  assert.deepEqual(clientSizeAsk({ ...base, sizeMin: 1, sizeMax: 2, sizeUnit: "acres", sizeAreaType: "land" }), { lot: { min: 43_560, max: 87_120 } });
  assert.deepEqual(clientSizeAsk({ ...base, sizeMin: 0.5, sizeUnit: "acres", sizeAreaType: "land" }), { lot: { min: 21_780, max: null } });
  assert.deepEqual(clientSizeAsk({ ...base, sizeMin: 5_000, sizeUnit: "sq_ft", sizeAreaType: null }), { floor: { min: 5_000, max: null } });
  assert.deepEqual(clientSizeAsk({ ...base, sizeMax: 3_000, sizeUnit: "sq_ft", sizeAreaType: "floor", squareFeetMin: 8_000 }), { floor: { min: null, max: 3_000 } }, "a size set wins over the legacy minimum");
  assert.deepEqual(clientSizeAsk({ ...base, squareFeetMin: 8_000 }), { floor: { min: 8_000, max: null } }, "legacy square_feet_min alone is a floor minimum");
  assert.deepEqual(clientSizeAsk({ ...base, squareFeetMin: 0 }), {}, "a zero legacy minimum is no ask");
  assert.deepEqual(clientSizeAsk({ ...base, sizeMin: 0, sizeUnit: "sq_ft" }), {}, "a zero size is no ask");
  assert.deepEqual(clientSizeAsk(base), {});
});

test("clientFlexConfirm: only a flexible client with a confirm time is confirmed, by the CRM record (never the uuid)", () => {
  const at = "2026-11-19T10:00:00.000Z";
  assert.deepEqual(clientFlexConfirm({ sizeFlexible: true, sizeFlexibleAt: at }), { by: "CRM record", at });
  assert.equal(clientFlexConfirm({ sizeFlexible: true, sizeFlexibleAt: null }), undefined, "a flag with no time is not confirmed");
  assert.equal(clientFlexConfirm({ sizeFlexible: false, sizeFlexibleAt: at }), undefined);
  assert.equal(clientFlexConfirm({ sizeFlexible: undefined, sizeFlexibleAt: at }), undefined);
});
