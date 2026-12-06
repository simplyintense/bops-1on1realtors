import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { askOf, bandOf, FAIR, reapplyPenalties, totalScore, type AutomatchAsk, type AutomatchPair, type DemandRow, scorePair } from "../flow/automatch.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { applySizeGate, applySizeUnknownPenalty, clientFlexConfirm, clientSizeAsk, confirmedSizeFirst, emailable, type FlexConfirm, holdLabel, knownSizeFigure, landOrCommercialPair, listingFloorSqft, searchSizeFilterVerdict, sizeBand, sizeFilterVerdict, sizeGate, sizeUnconfirmedMayBeEmailed, SIZE_ABOUT, SIZE_IS_FROM_NOTE, SIZE_NO_BUDGET_CAP, SIZE_OUT_PENALTY, SIZE_UNDER, SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL, SIZE_UNKNOWN_PENALTY, SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL } from "../flow/size-gate.ts";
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

/** The verdict alone, so a test reads as the band it means (there is no held verdict for size any more). */
const bandOfGate = (ask: { floor?: Size | null; lot?: Size | null }, l: Listing) => sizeGate(ask, l).verdict;

test("Wendy's example, rent and sale: about 20,000 sq ft warehouse, floor area, the bands (70% is the line: 14,000 and up fits)", () => {
  const ask = { floor: FLOOR(20_000) };
  const cases: [number, string][] = [
    [5_000, "out"],
    [10_000, "out"],
    [13_999, "out"],
    [14_000, "fits"],
    [15_000, "fits"],
    [18_000, "fits"],
    [19_000, "fits"],
    [20_000, "fits"],
    [24_000, "fits"],
    [30_000, "fits"],
    [60_000, "fits"],
  ];
  for (const listingType of ["rent", "sale"] as const) {
    for (const [sqft, want] of cases) {
      const l = WAREHOUSE({ listingType, squareFeet: `${sqft.toLocaleString("en-US")} sq ft` });
      assert.equal(bandOfGate(ask, l), want, `${listingType} ${sqft} sq ft against about 20,000`);
    }
  }
});

test("a range asked, 10,000 to 25,000 sq ft: 9,800 and 8,000 fit, 7,000 fits (70%), 6,900 out, 25,000 fits, 26,000 and 32,000 out (a stated maximum is a hard limit)", () => {
  const ask = { floor: FLOOR(10_000, 25_000) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(9_800), "fits");
  assert.equal(at(8_000), "fits", "80% is a little under, a fit");
  assert.equal(at(7_000), "fits", "exactly 70% fits");
  assert.equal(at(6_900), "out", "69% is out");
  assert.equal(at(25_000), "fits");
  assert.equal(at(26_000), "out", "past the range's top is out");
  assert.equal(at(32_000), "out", "a bigger space past the top is out, not fitted");
});

test("a bigger space is left out only past a stated maximum or the no-budget cap: min-only asks keep bigger spaces; the sentence says bigger for a stated maximum", () => {
  assert.deepEqual(sizeGate({ floor: FLOOR(5_000) }, WAREHOUSE({ squareFeet: "10,000 sq ft" })), { verdict: "fits", text: "10,000 sq ft floor area fits the 5,000 sq ft or more asked" });
  assert.equal(sizeGate({ lot: FLOOR(5_000) }, LAND({ lotSqft: 10_000 })).verdict, "fits", "a lot bigger than asked is a fit too");
  assert.deepEqual(sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "60,000 sq ft" })), { verdict: "fits", text: "60,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  const past = sizeGate({ floor: FLOOR(10_000, 25_000) }, WAREHOUSE({ squareFeet: "40,000 sq ft" }));
  assert.deepEqual(past, { verdict: "out", text: "40,000 sq ft is bigger than the most asked (10,000 sq ft to 25,000 sq ft)" });
  const lotPast = sizeGate({ lot: FLOOR(43_560, 87_120) }, LAND({ lotSqft: 200_000 }));
  assert.equal(lotPast.verdict, "out");
  assert.match(lotPast.verdict === "out" ? lotPast.text : "", /is bigger than the most asked \(.*\)$/, "a lot past a stated maximum says bigger");
  assert.equal(sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "60,000 sq ft", sizeIsFrom: true })).verdict, "fits");
});

test("the 1,000 sq ft ask: 800 fits a little under; 700 fits (70%); 699 is out; 750 and 749 fit (both at or above 70%)", () => {
  const ask = { floor: FLOOR(1_000) };
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "800 sq ft" })), { verdict: "fits", text: "800 sq ft floor area is a little under the 1,000 sq ft or more asked" });
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "700 sq ft" })), "fits", "exactly 70% fits");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "699 sq ft" })), "out", "69% is out");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "750 sq ft" })), "fits");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "749 sq ft" })), "fits");
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "700 sq ft" })), { verdict: "fits", text: "700 sq ft floor area is a little under the 1,000 sq ft or more asked" });
  const [sent] = applySizeGate([flexPair("near", WAREHOUSE({ id: "near", squareFeet: "800 sq ft" }), { floor: FLOOR(1_000) })]);
  assert.equal(sent.sizeHold, undefined, "a figure under the ask but at 70% or more is not held");
  assert.ok(sent.reason.endsWith("800 sq ft floor area is a little under the 1,000 sq ft or more asked"), sent.reason);
});

test("19,000 for 20,000 (95%) is a plain fit; 20,000 is a plain fit; 18,000 is a fit a little under, not held", () => {
  const ask = { floor: FLOOR(20_000) };
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "19,000 sq ft" })), { verdict: "fits", text: "19,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "20,000 sq ft" })), { verdict: "fits", text: "20,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft" })), { verdict: "fits", text: "18,000 sq ft floor area is a little under the 20,000 sq ft or more asked" });
});

test("the 70% fit line for 20,000: 13,800 is out, 14,000 and 14,200 fit (a little under), 13,999 is out", () => {
  const ask = { floor: FLOOR(20_000) };
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "13,800 sq ft" })), { verdict: "out", text: "13,800 sq ft is too small for the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "14,000 sq ft" })), { verdict: "fits", text: "14,000 sq ft floor area is a little under the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "14,200 sq ft" })), { verdict: "fits", text: "14,200 sq ft floor area is a little under the 20,000 sq ft or more asked" });
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "13,999 sq ft" })), "out");
});

test("the edges, floor and lot, sq ft and acres: 69% is out, 70% and 71% fit (a little under); a 1-acre ask: 0.69 acre out, 0.70 acre fits", () => {
  // Floor area, sq ft: 20,000 asked. 69% = 13,800 (out); 70% = 14,000 (fits); 71% = 14,200 (fits).
  for (const [sqft, want] of [[13_800, "out"], [14_000, "fits"], [14_200, "fits"]] as const) {
    assert.equal(bandOfGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: `${sqft} sq ft` })), want, `floor ${sqft} against 20,000`);
  }
  // Floor area, sq ft: 1,000 asked. 69% = 690 (out); 70% = 700 (fits); 71% = 710 (fits).
  for (const [sqft, want] of [[690, "out"], [700, "fits"], [710, "fits"]] as const) {
    assert.equal(bandOfGate({ floor: FLOOR(1_000) }, WAREHOUSE({ squareFeet: `${sqft} sq ft` })), want, `floor ${sqft} against 1,000`);
  }
  // Lot, sq ft: a 43,560 sq ft (1 acre) ask. 69% = 30,056.4 (30,056 out); 70% = 30,492 (fits); 71% = 30,928 (fits).
  for (const [lotSqft, want] of [[30_056, "out"], [30_492, "fits"], [30_928, "fits"]] as const) {
    assert.equal(bandOfGate({ lot: FLOOR(43_560) }, LAND({ lotSqft })), want, `lot ${lotSqft} sq ft against 1 acre`);
  }
  // Lot, acres: 0.69 acre is 30,056 sq ft (out) and 0.70 acre is 30,492 sq ft (fits), against a 1 acre ask. Whole sq ft, so no float drift.
  assert.equal(bandOfGate({ lot: FLOOR(43_560) }, LAND({ lotSqft: 30_056 })), "out", "0.69 acre");
  assert.equal(bandOfGate({ lot: FLOOR(43_560) }, LAND({ lotSqft: 30_492 })), "fits", "0.70 acre");
  // A 2 acre ask (87,120 sq ft): 70% is 60,984 sq ft (fits), 69% is 60,113 sq ft (out).
  assert.equal(bandOfGate({ lot: FLOOR(87_120) }, LAND({ lotSqft: 60_984 })), "fits", "1.4 acres against 2 acres is exactly 70%");
  assert.equal(bandOfGate({ lot: FLOOR(87_120) }, LAND({ lotSqft: 60_113 })), "out", "1.38 acres against 2 acres is 69%");
});

test("the no-hold rule: a figure from 70% up to the ask is a fit in every case, and nothing is held for size", () => {
  const ask = { floor: FLOOR(20_000) };
  for (const sqft of [14_000, 15_000, 16_000, 17_000, 18_000, 18_999, 19_000]) {
    const g = sizeGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
    assert.equal(g.verdict, "fits", `${sqft}`);
  }
  const [got] = applySizeGate([flexPair("nohold", WAREHOUSE({ id: "nh", squareFeet: "15,000 sq ft" }))], { flexConfirmed: () => CONFIRM });
  assert.equal(got.sizeHold, undefined, "not held");
  assert.equal(got.sizeFlex, undefined, "no confirm is recorded: there was nothing to confirm");
  assert.equal(emailable([got]).length, 1, "sent");
});

test("there is no near-miss config any more: the fit line is 70% of the ask whatever the listing, and the nearMiss option is gone", () => {
  assert.equal(SIZE_ABOUT, 0.05);
  assert.equal(SIZE_UNDER, 0.3, "the under-cutoff is 30%: 70% is the fit line");
  assert.equal(sizeBand(14_000, FLOOR(20_000)), "fits");
  assert.equal(sizeBand(13_999, FLOOR(20_000)), "under");
  assert.equal(sizeBand(700, FLOOR(1_000)), "fits");
  assert.equal(sizeBand(699, FLOOR(1_000)), "under");
  // The old 200 sq ft near-miss floor (800 for 1,000) no longer shrinks the fit band: 700 to 799 fit too.
  assert.equal(sizeBand(750, FLOOR(1_000)), "fits", "not held, and not out, below the old 800 floor");
  assert.equal(sizeBand(16_000, FLOOR(20_000)), "fits", "16,000 is 80%: a fit, not a hold");
});

test("a narrow range, 5,000 to 5,500 sq ft: 700 out; 5,000 and 5,500 fit; 6,800 and 7,000 are out (past the stated top)", () => {
  const ask = { floor: FLOOR(5_000, 5_500) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(700), "out");
  assert.equal(at(5_000), "fits");
  assert.equal(at(5_500), "fits");
  assert.equal(at(6_800), "out");
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "7,000 sq ft" })), { verdict: "out", text: "7,000 sq ft is bigger than the most asked (5,000 sq ft to 5,500 sq ft)" });
});

test("a maximum alone, up to 5,000 sq ft: 1,000 fits, 5,000 fits (the maximum itself), 6,000 and 6,300 are out (a stated maximum is a hard limit)", () => {
  const ask = { floor: FLOOR(null, 5_000) };
  const at = (sqft: number) => bandOfGate(ask, WAREHOUSE({ squareFeet: `${sqft} sq ft` }));
  assert.equal(at(1_000), "fits");
  assert.equal(at(5_000), "fits");
  assert.equal(at(6_000), "out");
  assert.equal(at(6_300), "out");
  const bigger = sizeGate(ask, WAREHOUSE({ squareFeet: "6,300 sq ft" }));
  assert.deepEqual(bigger, { verdict: "out", text: "6,300 sq ft is bigger than the most asked (up to 5,000 sq ft)" });
});

test("the band's boundaries: 95% is the plain-fit line, 70% the under-cutoff; there is no over band and no hold band", () => {
  assert.equal(sizeBand(19_000, FLOOR(20_000)), "fits", "exactly 95% fits, plainly");
  assert.equal(sizeBand(18_999, FLOOR(20_000)), "fits", "a little under, a fit");
  assert.equal(sizeBand(14_000, FLOOR(20_000)), "fits", "exactly 70% fits");
  assert.equal(sizeBand(13_999, FLOOR(20_000)), "under");
  assert.equal(sizeBand(30_000, FLOOR(20_000)), "fits");
  assert.equal(sizeBand(30_001, FLOOR(20_000)), "fits", "a bigger space is a fit, not over");
  assert.equal(sizeBand(1_000_000, FLOOR(20_000)), "fits");
  assert.equal(sizeBand(31_251, FLOOR(10_000, 25_000)), "fits", "past a range's top is a fit too");
});

test("sizeIsFrom: a figure below the ask is fits, never under; a bigger one is fits too", () => {
  const asked = FLOOR(20_000);
  assert.equal(sizeBand(13_999, asked, true), "fits", "well under 70% still fits when it is the smallest unit");
  assert.equal(sizeBand(5_000, asked, true), "fits");
  assert.equal(sizeBand(14_000, asked, true), "fits");
  assert.equal(sizeBand(18_999, asked, true), "fits");
  assert.equal(sizeBand(19_000, asked, true), "fits");
  assert.equal(sizeBand(30_000, asked, true), "fits");
  assert.equal(sizeBand(30_001, asked, true), "fits", "the smallest unit past the old cap is a fit now");
  assert.equal(sizeBand(31_251, FLOOR(10_000, 25_000), true), "fits");
  // Without the flag, the line is the same 70%.
  assert.equal(sizeBand(13_999, asked), "under");
  assert.equal(sizeBand(18_999, asked), "fits");
});

test("sizeIsFrom on a floor or lot ask: below the ask is a fit, never held or out-small; wording does not say from", () => {
  const floorAsk = { floor: FLOOR(20_000) };
  const smallFloor = WAREHOUSE({ squareFeet: "5,000 sq ft", sizeIsFrom: true, sizeBasis: "floor" });
  const g = sizeGate(floorAsk, smallFloor);
  assert.equal(g.verdict, "fits");
  assert.equal(g.verdict === "fits" ? g.text : "", "5,000 sq ft floor area fits the 20,000 sq ft or more asked");
  assert.equal((g.verdict === "fits" ? g.text : "").toLowerCase().includes("from"), false);
  assert.equal(sizeGate(floorAsk, WAREHOUSE({ squareFeet: "5,000 sq ft", sizeBasis: "floor" })).verdict, "out");
  const plainUnder = sizeGate(floorAsk, WAREHOUSE({ squareFeet: "16,000 sq ft", sizeBasis: "floor" }));
  assert.equal(plainUnder.verdict, "fits", "80% is a fit a little under, with or without the flag");
  assert.equal(sizeGate(floorAsk, WAREHOUSE({ squareFeet: "16,000 sq ft", sizeIsFrom: true, sizeBasis: "floor" })).verdict, "fits");
  const big = sizeGate(floorAsk, WAREHOUSE({ squareFeet: "40,000 sq ft", sizeIsFrom: true, sizeBasis: "floor" }));
  assert.deepEqual(big, { verdict: "fits", text: "40,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  assert.equal((big.verdict === "fits" ? big.text : "").toLowerCase().includes("from"), false);

  const lotAsk = { lot: FLOOR(10_000) };
  const smallLot = LAND({ lotSqft: 5_000, sizeIsFrom: true });
  const lot = sizeGate(lotAsk, smallLot);
  assert.equal(lot.verdict, "fits");
  assert.equal((lot.verdict === "fits" ? lot.text : "").toLowerCase().includes("from"), false);
  assert.equal(sizeGate(lotAsk, LAND({ lotSqft: 5_000 })).verdict, "out");
  assert.equal(sizeGate(lotAsk, LAND({ lotSqft: 7_500 })).verdict, "fits", "75% of the lot is a fit a little under (70% is the line)");
  assert.equal(sizeGate(lotAsk, LAND({ lotSqft: 6_999 })).verdict, "out", "just under 70% of the lot is out");
  assert.equal(sizeGate(lotAsk, LAND({ lotSqft: 7_500, sizeIsFrom: true })).verdict, "fits");
});

test("sizeIsFrom does not change an unknown or unclear size", () => {
  const ask = { floor: FLOOR(20_000) };
  const unknown = sizeGate(ask, WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000, sizeIsFrom: true }));
  assert.equal(unknown.verdict, "unknown");
  const landMarked = sizeGate(ask, WAREHOUSE({ squareFeet: "11,000 sq ft", sizeBasis: "land", sizeIsFrom: true }));
  assert.equal(landMarked.verdict, "unknown");
  const unclear = sizeGate(ask, WAREHOUSE({ squareFeet: "5,000-8,000 sq ft", sizeIsFrom: true }));
  assert.equal(unclear.verdict, "unknown");
  assert.equal(SIZE_IS_FROM_NOTE, "size is the smallest unit");
  assert.equal(SIZE_IS_FROM_NOTE.toLowerCase().includes("from"), false);
});


test("a warehouse with only a lot figure (no floor area) is unknown: scored lower, not held", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000 }));
  assert.deepEqual(g, { verdict: "unknown", text: "Size unconfirmed: only the land area is listed (40,000 sq ft), scored lower" });
});

test("a commercial listing whose floor area equals its land figure is unknown: scored lower, not held", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: "20,000 sq ft", lotSqft: 20_000 }));
  assert.equal(g.verdict, "unknown");
  assert.match(g.verdict === "unknown" ? g.text : "", /^Size unconfirmed: floor area unclear \(same figure as the land, 20,000 sq ft\), scored lower$/);
  // Within 1% counts as the same figure; 5% apart is not.
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "20,100 sq ft", lotSqft: 20_000 })).verdict, "unknown");
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "21,000 sq ft", lotSqft: 20_000 })).verdict, "fits");
  // A residential listing is not held for this (only commercial and land listings are).
  assert.equal(sizeGate(ask, WAREHOUSE({ propertyKind: "rental", squareFeet: "20,000 sq ft", lotSqft: 20_000 })).verdict, "fits");
});

test("a floor area that is empty or unparseable is unknown: scored lower, not held", () => {
  const ask = { floor: FLOOR(20_000) };
  for (const squareFeet of ["", "approx. big", null, undefined]) {
    const g = sizeGate(ask, WAREHOUSE({ squareFeet: squareFeet as string | null | undefined }));
    assert.deepEqual(g, { verdict: "unknown", text: "Size unconfirmed: floor area not listed, scored lower" }, `squareFeet ${JSON.stringify(squareFeet)}`);
  }
  assert.equal(listingFloorSqft({ squareFeet: "" }), null);
  assert.equal(listingFloorSqft({ squareFeet: "approx. big" }), null);
  assert.equal(listingFloorSqft({ squareFeet: "up to 3,000 sq ft" }), 3_000, "a maximum alone reads as the figure");
  assert.equal(listingFloorSqft({ squareFeet: 2_500 }), 2_500, "a bare number in the CRM's square feet field is sq ft");
});

test("a land ask (lot, 1 acre or more) against a land listing: 30,000 out (under 70%), 40,000 fits a little under, no lot listed unknown (scored lower)", () => {
  const ask = { lot: FLOOR(43_560) };
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 30_000 })), "out");
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 40_000 })), "fits");
  assert.deepEqual(sizeGate(ask, LAND({ lotSqft: null })), { verdict: "unknown", text: "Size unconfirmed: lot size not listed, scored lower" });
  assert.equal(bandOfGate(ask, LAND({ lotSqft: 43_560 })), "fits");
});

test("the lot's sentence says lot and names the figures as they read: a little under is a fit, with the note; no hold text", () => {
  const g = sizeGate({ lot: FLOOR(43_560) }, LAND({ lotSqft: 40_000 }));
  assert.deepEqual(g, { verdict: "fits", text: "0.92 acres lot is a little under the 1 acre or more asked" });
});

test("the floor area sentences read as staff expect: fits, a little under, too small; a bigger space fits with its plain sentence", () => {
  const ask = { floor: FLOOR(20_000) };
  const fit = sizeGate(ask, WAREHOUSE({ squareFeet: "20,000 sq ft" }));
  assert.deepEqual(fit, { verdict: "fits", text: "20,000 sq ft floor area fits the 20,000 sq ft or more asked" });
  const littleUnder = sizeGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft" }));
  assert.deepEqual(littleUnder, { verdict: "fits", text: "18,000 sq ft floor area is a little under the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "10,000 sq ft" })), { verdict: "out", text: "10,000 sq ft is too small for the 20,000 sq ft or more asked" });
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "60,000 sq ft" })), { verdict: "fits", text: "60,000 sq ft floor area fits the 20,000 sq ft or more asked" });
});

test("the budget is still a score part, not a size check: a listing at twice the budget loses its 25 price points, and the size gate keeps its bigger space", () => {
  // FLAT_ASK is a 2-bed rental at a 10,000 budget. The price part is full at or under the budget and 0 at 20% over (automatch.ts).
  const ask = FLAT_ASK({ floor: FLOOR(5_000) });
  const inBudget = scoredWith(ask, FLAT({ id: "in-budget", price: 9_000, squareFeet: "10,000 sq ft" }));
  const overBudget = scoredWith(ask, FLAT({ id: "over-budget", price: 20_000, squareFeet: "10,000 sq ft" }));
  assert.equal(inBudget.parts.price - overBudget.parts.price, 25, "the whole price part is the difference");
  assert.equal(overBudget.parts.price, 0, "twice the budget is past 20% over: no price points");
  assert.ok(overBudget.score < inBudget.score, "the budget moves the score");
  const [kept] = applySizeGate([overBudget]);
  assert.equal(kept?.listing.id, "over-budget", "the bigger space is not dropped for its size");
  assert.equal(kept?.sizeHold, undefined);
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

test("applySizeGate: an out pair is dropped, a 70% pair is sent with its note (not held), a fit gets its sentence, none is untouched", () => {
  const ask = (id: string, floor: Size | null) => ASK({ id, floor: floor ?? undefined });
  const score = (a: AutomatchAsk, l: Listing): AutomatchPair => ({ ...scorePair(a, l, { areaRelation: "same", now: NOW }), ask: a, listing: l, areaRelation: "same" });
  const out = score(ask("out", FLOOR(20_000)), WAREHOUSE({ id: "o", squareFeet: "5,000 sq ft" }));
  const little = score(ask("little", FLOOR(20_000)), WAREHOUSE({ id: "l", squareFeet: "18,000 sq ft" }));
  const fits = score(ask("fits", FLOOR(20_000)), WAREHOUSE({ id: "f", squareFeet: "24,000 sq ft" }));
  const none = score(ask("none", null), WAREHOUSE({ id: "n", squareFeet: "5,000 sq ft" }));
  const originalReason = none.reason;
  const got = applySizeGate([out, little, fits, none]);
  assert.deepEqual(got.map((p) => p.ask.id), ["little", "fits", "none"], "the out pair is dropped; the others keep their order");
  assert.equal(got[0].sizeHold, undefined, "a 90% figure is sent, not held");
  assert.equal(got[0].sizeFlex, undefined);
  assert.ok(got[0].reason.endsWith("18,000 sq ft floor area is a little under the 20,000 sq ft or more asked"), got[0].reason);
  assert.equal(got[1].sizeHold, undefined);
  assert.ok(got[1].reason.endsWith("24,000 sq ft floor area fits the 20,000 sq ft or more asked"));
  assert.equal(got[2], none, "a pair with no size asked is passed through as it was");
  assert.equal(got[2].reason, originalReason);
  assert.equal(got[0].score, little.score, "the gate never changes a score");
  assert.deepEqual(emailable(got).map((p) => p.ask.id), ["little", "fits", "none"], "nothing is held for size, so all three are emailable");
});

test("applySizeGate: a pair at 70% is kept and sent (a little under); a pair at 69% is dropped", () => {
  const score = (id: string, floor: Size, l: Listing): AutomatchPair => {
    const a = ASK({ id, floor });
    return { ...scorePair(a, l, { areaRelation: "same", now: NOW }), ask: a, listing: l, areaRelation: "same" };
  };
  const at70 = score("at70", FLOOR(20_000), WAREHOUSE({ id: "w14", squareFeet: "14,000 sq ft" }));
  const at69 = score("at69", FLOOR(20_000), WAREHOUSE({ id: "w13", squareFeet: "13,800 sq ft" }));
  const got = applySizeGate([at70, at69]);
  assert.deepEqual(got.map((p) => p.listing.id), ["w14"], "the 70% pair is kept; the 69% pair is dropped");
  assert.equal(got[0].sizeHold, undefined, "the 70% pair is sent, not held");
  assert.ok(got[0].reason.endsWith("14,000 sq ft floor area is a little under the 20,000 sq ft or more asked"), got[0].reason);
  assert.deepEqual(emailable(got).map((p) => p.listing.id), ["w14"]);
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

test("the alert path: a well-under pair is never turned into an agent alert; a bigger one is kept; a listing with no floor area is scored lower and still alerted; the gate off keeps all four", async () => {
  // A strong 2-bed rental in Westmoorings asking for about 1,000 sq ft. Four listings: one with no floor area listed (unknown: scored
  // 5 lower, still strong, so alerted), one at 1,000 sq ft (fits, so it is alerted), one at 500 sq ft (under 70%: dropped), one at
  // 5,000 sq ft (a bigger space: not dropped for its size, so alerted).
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
    FLAT({ id: "small", title: "Small flat, Westmoorings", url: "https://1on1realtors.com/property/small", squareFeet: "500 sq ft" }),
    FLAT({ id: "big", title: "Big flat, Westmoorings", url: "https://1on1realtors.com/property/big", squareFeet: "5,000 sq ft" }),
  ];
  const seam = fakeSeam(listings, [OWNER_AGENT]);
  const env = { BOPS_PUBLIC_URL: "https://bops.example" };

  const gated = await automatchRun({ env, root, seam, areas: AREAS, now: NOW });
  assert.deepEqual(
    gated.result.pairs.map((p: AutomatchRow) => p.listing.title).sort(),
    ["Big flat, Westmoorings", "Fits flat, Westmoorings", "No size flat, Westmoorings"],
    "the well-under listing is gone from the desk; the bigger one is kept",
  );
  const held = gated.result.pairs.find((p: AutomatchRow) => p.listing.title === "No size flat, Westmoorings");
  assert.equal(held?.sizeHold, undefined, "the listing with no floor area is not held");
  assert.equal(held?.sizeUnknown?.points, 5, "it is scored lower instead, with the note");

  const alertsGated = await loadAutoMatchAlerts({ env, root, seam, areas: AREAS, now: NOW });
  const titles = alertsGated.alerts.map((a) => a.listingTitle).sort();
  assert.deepEqual(titles, ["Big, Westmoorings, 2-bed apartment", "Fits, Westmoorings, 2-bed apartment", "No size, Westmoorings, 2-bed apartment"], "the fitting, bigger and unknown-size ones (still strong) are alerted; the well-under one is not");

  const ungated = await automatchRun({ env, root, seam, areas: AREAS, now: NOW, sizeGate: false });
  assert.equal(ungated.result.pairs.length, 4, "with the gate off (the dry run), all four pairs are there, unmarked");
  assert.ok(ungated.result.pairs.every((p: AutomatchRow) => p.sizeHold === undefined));
});

test("the asked size's wording: a single figure is 'or more', a maximum is 'up to', a range is 'to'; a floor area stays in sq ft, a lot may read in acres", () => {
  assert.equal(askedSizeLabel(FLOOR(20_000), sqftLabel), "20,000 sq ft or more");
  assert.equal(askedSizeLabel(FLOOR(null, 5_000), sqftLabel), "up to 5,000 sq ft");
  assert.equal(askedSizeLabel(FLOOR(10_000, 25_000), sqftLabel), "10,000 sq ft to 25,000 sq ft");
  assert.equal(askedSizeLabel(FLOOR(43_560)), "1 acre or more", "the lot's default wording reads in acres, as lotFit does");
});

test("the dry run compares the gate off and on: the excluded and scored-lower counts, the strong pairs not emailed, and no contact details printed", async () => {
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
    FLAT({ id: "small", title: "Small flat, Westmoorings", url: "https://1on1realtors.com/property/small", squareFeet: "500 sq ft" }),
    FLAT({ id: "big", title: "Big flat, Westmoorings", url: "https://1on1realtors.com/property/big", squareFeet: "5,000 sq ft" }),
  ];
  const seam = fakeSeam(listings, [OWNER_AGENT]);
  const first = await sizeGateDryRun({ root, seam, areas: AREAS });
  assert.deepEqual(first.before, { strong: 4, fair: 0 }, "the gate off: all four pairs");
  assert.deepEqual(first.after, { strong: 3, fair: 0 }, "the gate on: the well-under one is gone; the bigger one stays");
  assert.equal(first.byBand.strong.excluded, 1);
  assert.equal(first.byBand.strong["scored lower"], 1);
  assert.equal(first.byBand.strong.unchanged, 2, "the fit and the bigger space are unchanged");
  assert.equal(first.strongNotEmailed, 1, "only the excluded pair would not be emailed: the unknown-size one is scored lower and still sent");
  assert.equal(first.sample.length, 2, "the changed pairs, up to the sample size");

  const askId = first.compared[0].ask.id;
  const second = await sizeGateDryRun({ root, seam, areas: AREAS, asks: [askId] });
  assert.equal(second.asks[askId].length, 4, "every before pair of the asked ask");

  const printed = summaryText(second) + JSON.stringify(reportJson(second));
  for (const secret of ["+18685550199", "Test Renter", "dana@1on1.example", "Dana Holder", "Test Group A", "chat-test"]) {
    assert.equal(printed.includes(secret), false, `the dry run never prints ${secret}`);
  }
  assert.match(summaryText(second), /excluded \(too small or too big\) 1, scored lower 1, unchanged 2/);
  assert.equal(summaryText(second).includes("held flex"), false, "the dry run has no held-for-flexibility line any more");
});

/** A scored pair for one ask (a 20,000 sq ft warehouse ask, the id given) against one listing, as applySizeGate reads it. */
const flexPair = (askId: string, listing: Listing, over: Partial<AutomatchAsk> = {}): AutomatchPair => {
  const ask = ASK({ id: askId, floor: FLOOR(20_000), ...over });
  return { ...scorePair(ask, listing, { areaRelation: "same", now: NOW }), ask, listing, areaRelation: "same" };
};
const CONFIRM: FlexConfirm = { by: "Test Agent", at: "2026-12-02T09:00:00.000Z" };
const confirmAll = { flexConfirmed: () => CONFIRM };

test("Wendy's example, revised: 18,000 and 15,000 sq ft against a 20,000 sq ft ask are both sent as fits, with or without an agent's confirm (no hold band)", () => {
  const pairs = [flexPair("a", WAREHOUSE({ id: "w18", squareFeet: "18,000 sq ft" })), flexPair("a", WAREHOUSE({ id: "w15", squareFeet: "15,000 sq ft" }))];
  const sent = applySizeGate(pairs);
  assert.deepEqual(sent.map((p) => p.listing.id), ["w18", "w15"]);
  assert.deepEqual(sent.map((p) => p.sizeHold), [undefined, undefined], "not held");
  assert.deepEqual(sent.map((p) => p.sizeFlex), [undefined, undefined], "no confirm was needed or recorded");
  assert.ok(sent[0].reason.endsWith("18,000 sq ft floor area is a little under the 20,000 sq ft or more asked"), sent[0].reason);
  assert.ok(sent[1].reason.endsWith("15,000 sq ft floor area is a little under the 20,000 sq ft or more asked"), sent[1].reason);
  assert.equal(emailable(sent).length, 2, "both are emailable at once");
  assert.deepEqual(applySizeGate(pairs, confirmAll), sent, "the confirm changes nothing");
  assert.equal(sent[0].score, pairs[0].score, "the gate never changes a score");
});

test("a 13,999 sq ft listing (under 70%) stays out even when the agent confirms flexibility: the confirm changes nothing", () => {
  assert.deepEqual(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "13,999 sq ft" }))], confirmAll), []);
  assert.equal(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "14,000 sq ft" }))], confirmAll).length, 1, "14,000 is a fit");
});

test("a land-only listing is not held, so a confirm changes nothing: it is sent scored lower, with the land wording", () => {
  const got = applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000 }))], confirmAll);
  assert.equal(got.length, 1);
  assert.equal(got[0].sizeHold, undefined);
  assert.equal(got[0].sizeFlex, undefined, "no flex confirm: there was no flex hold");
  assert.equal(got[0].sizeUnknown?.text, "Size unconfirmed: only the land area is listed (40,000 sq ft), scored lower");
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

test("emailable: with no size hold, a confirm is not needed for any ask: an 18,000 pair is emailable whether or not its ask is confirmed", () => {
  const pairs = [
    flexPair("confirmed", WAREHOUSE({ id: "c", squareFeet: "18,000 sq ft" })),
    flexPair("unconfirmed", WAREHOUSE({ id: "u", squareFeet: "18,000 sq ft" })),
    flexPair("fits", WAREHOUSE({ id: "f", squareFeet: "24,000 sq ft" })),
  ];
  const got = applySizeGate(pairs, { flexConfirmed: (askId) => (askId === "confirmed" ? CONFIRM : undefined) });
  assert.deepEqual(emailable(got).map((p) => p.listing.id), ["c", "u", "f"]);
  assert.deepEqual(got.map((p) => p.sizeFlex), [undefined, undefined, undefined], "the confirm is inert for size");
});

test("holdLabel names the use hold 'Held: confirm the kind of space'; the flex label is kept for the desk's older control", () => {
  assert.equal(holdLabel({ kind: "use", text: "" }), "Held: confirm the kind of space");
  assert.equal(holdLabel({ kind: "flex", text: "" }), "Held: confirm size flexibility");
});

/* ---------------- the CRM's floor-or-land marker (size_basis) ---------------- */

test("marker land: the squareFeet figure is the land, so the floor is unknown (scored lower) with the land wording, and is never a floor", () => {
  const ask = { floor: FLOOR(20_000) };
  const g = sizeGate(ask, WAREHOUSE({ squareFeet: "24,000 sq ft", sizeBasis: "land" }));
  assert.equal(g.verdict, "unknown");
  assert.equal(g.verdict === "unknown" ? g.text : "", "Size unconfirmed: only the land area is listed (24,000 sq ft), scored lower");
  assert.equal(listingFloorSqft({ squareFeet: "24,000 sq ft", sizeBasis: "land" }), null);
  // No figure to call land: the old wording for a missing floor area, with the lot if there is one.
  const noFigure = sizeGate(ask, WAREHOUSE({ squareFeet: undefined, lotSqft: 40_000, sizeBasis: "land" }));
  assert.equal(noFigure.verdict === "unknown" ? noFigure.text : "", "Size unconfirmed: only the land area is listed (40,000 sq ft), scored lower");
});

test("marker unclear (the column's default): every floor ask is unknown (scored lower, not held), whatever the figure", () => {
  const ask = { floor: FLOOR(20_000) };
  for (const squareFeet of ["20,000 sq ft", "5,000 sq ft", undefined]) {
    const g = sizeGate(ask, WAREHOUSE({ squareFeet, sizeBasis: "unclear" }));
    assert.deepEqual(g, { verdict: "unknown", text: "Size unconfirmed: floor area unclear, scored lower" }, String(squareFeet));
  }
  assert.equal(listingFloorSqft({ squareFeet: "20,000 sq ft", sizeBasis: "unclear" }), null);
});

test("marker floor: the figure is trusted, so the same-figure-as-land guess is skipped; no marker reads as before", () => {
  const ask = { floor: FLOOR(20_000) };
  const same = { squareFeet: "20,000 sq ft", lotSqft: 20_000 };
  assert.equal(bandOfGate(ask, WAREHOUSE(same)), "unknown", "unmarked, the same figure for floor and land is unknown (scored lower)");
  assert.equal(bandOfGate(ask, WAREHOUSE({ ...same, sizeBasis: "floor" })), "fits", "marked floor, it is trusted");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft", sizeBasis: "floor" })), "fits", "a little under, a fit");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "18,000 sq ft", sizeBasis: null })), "fits", "a null marker is no marker");
  assert.equal(bandOfGate(ask, WAREHOUSE({ squareFeet: "13,999 sq ft", sizeBasis: "floor" })), "out", "a marked floor under 70% is out");
  assert.equal(listingFloorSqft({ squareFeet: "18,000 sq ft", sizeBasis: "floor" }), 18_000);
});

test("a marker never changes the lot dimension", () => {
  const ask = { lot: FLOOR(43_560) };
  for (const sizeBasis of ["land", "unclear", "floor", null, undefined] as const) {
    assert.equal(bandOfGate(ask, LAND({ lotSqft: 40_000, sizeBasis })), "fits", String(sizeBasis));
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

/* ---------------- an unknown size is scored lower, not held (SIZE_UNKNOWN_PENALTY) ---------------- */

/** A residential rental flat ask: 2 beds, up to TT$10,000, in Westmoorings (the FLAT listing's area). Scores 100 with no size asked. */
const FLAT_ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ASK({ id: "flat-ask", area: "Westmoorings", type: "apartment", beds: 2, budget: 10_000, listingType: "rent", ...over });
/** A pair scored as the matcher scores it, for the ask against the listing (same area). */
const scoredWith = (ask: AutomatchAsk, listing: Listing): AutomatchPair => ({ ...scorePair(ask, listing, { areaRelation: "same", now: NOW }), ask, listing, areaRelation: "same" });
const UNKNOWN_FLOOR_TEXT = "Size unconfirmed: floor area not listed, scored lower";

test("an unknown floor area is not held: the pair is sent, scored lower by 5, with sizeUnknown and its note", () => {
  const pair = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "no-size" }));
  const [got] = applySizeGate([pair]);
  assert.equal(got.sizeHold, undefined, "not held");
  assert.equal(got.sizeFlex, undefined);
  assert.deepEqual(got.sizeUnknown, { points: 5, text: UNKNOWN_FLOOR_TEXT });
  assert.equal(got.score, pair.score - 5, "lowered by exactly 5");
  assert.ok(got.reason.endsWith(UNKNOWN_FLOOR_TEXT), got.reason);
  assert.deepEqual(got.penalty?.sizeUnknown, { points: 5, floor: FAIR }, "the size points and floor are on the pair's penalty, so feedback can't put them back");
  assert.equal(got.penalty?.points, 0, "the furnishing and kind points are kept apart from the size points");
  assert.equal(emailable([got]).length, 1, "an unknown size is emailable");
});

test("the penalty is exactly 5 for a residential seeker and 15 for a warehouse or land seeker", () => {
  assert.equal(SIZE_UNKNOWN_PENALTY, 5);
  assert.equal(SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL, 15);
  const residential = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "r" }));
  assert.equal(applySizeGate([residential])[0].score, residential.score - 5);
  const warehouse = flexPair("w", WAREHOUSE({ id: "w-unknown", squareFeet: undefined }));
  const [w] = applySizeGate([warehouse]);
  assert.equal(w.sizeUnknown?.points, 15, "a warehouse ask takes the bigger penalty");
  assert.equal(w.score, warehouse.score - 15);
  const landAsk = ASK({ id: "land-ask", type: "land", listingType: "sale", budget: 2_000_000, floor: FLOOR(20_000) });
  const land = scoredWith(landAsk, LAND({ id: "land-unknown", title: "Land, Maraval", lotSqft: null }));
  const [l] = applySizeGate([land]);
  assert.equal(l.sizeUnknown?.points, 15, "a land ask takes the bigger penalty");
  assert.equal(l.score, Math.max(0, land.score - 15));
});

test("landOrCommercialPair: land or commercial asks, warehouse and office asks (typed residential by categoryOfRequest), or no category with a land listing", () => {
  assert.equal(landOrCommercialPair({ type: "land", beds: null }, FLAT()), true);
  assert.equal(landOrCommercialPair({ type: "commercial", beds: null }, FLAT()), true);
  assert.equal(landOrCommercialPair({ type: "warehouse", beds: null }, FLAT()), true);
  assert.equal(landOrCommercialPair({ type: "office", beds: null }, FLAT()), true);
  assert.equal(landOrCommercialPair({ type: "apartment", beds: 2 }, FLAT()), false);
  assert.equal(landOrCommercialPair({ type: null, beds: null }, FLAT()), false, "no category and a residential listing");
});

test("landOrCommercialPair: a lot-size-only ask, a type or text naming retail, shop, showroom, venue or commercial, and a LAND or COMMERCIAL listing all count", () => {
  const lotOnly = { type: null, beds: null, lot: { min: 43_560, max: null } };
  assert.equal(landOrCommercialPair(lotOnly, FLAT()), true, "a lot-size-only ask");
  assert.equal(landOrCommercialPair({ ...lotOnly, floor: { min: 1_000, max: null } }, FLAT()), false, "a floor is named too: not lot-only");
  for (const text of ["looking for a shop in Port of Spain", "a showroom on the main road", "retail space", "a venue for events", "commercial premises"]) {
    assert.equal(landOrCommercialPair({ type: null, beds: null, text }, FLAT()), true, text);
  }
  assert.equal(landOrCommercialPair({ type: null, beds: 2, text: "2 bed apartment" }, FLAT()), false, "a residential text");
  assert.equal(landOrCommercialPair({ type: null, beds: 2 }, LAND()), true, "named as residential by its bedrooms, but the LISTING is land: it decides");
  assert.equal(landOrCommercialPair({ type: "apartment", beds: 2 }, WAREHOUSE()), true, "a commercial listing, whatever the ask");
});

test("sizeUnconfirmedMayBeEmailed: only a STRONG pair with an unconfirmed size may be emailed", () => {
  assert.equal(sizeUnconfirmedMayBeEmailed("strong"), true);
  assert.equal(sizeUnconfirmedMayBeEmailed("fair"), false);
  assert.equal(sizeUnconfirmedMayBeEmailed(null), false);
});

test("applySizeUnknownPenalty: a residential or land/commercial penalty never drops a match below FAIR; never below 0", () => {
  assert.equal(applySizeUnknownPenalty(78, 5, FAIR), 73, "strong 78 becomes fair 73");
  assert.equal(applySizeUnknownPenalty(75, 5, FAIR), 70, "the strong line less 5 is fair");
  assert.equal(applySizeUnknownPenalty(53, 5, FAIR), 50, "53 less 5 is 48, floored at FAIR 50");
  assert.equal(applySizeUnknownPenalty(52, 5, FAIR), 50, "52 stays at or above 50 (floored)");
  assert.equal(applySizeUnknownPenalty(50, 5, FAIR), 50, "exactly FAIR stays FAIR");
  assert.equal(applySizeUnknownPenalty(49, 5, FAIR), 44, "below FAIR: plain, 49 becomes 44");
  assert.equal(applySizeUnknownPenalty(60, 15, FAIR), 50, "land or commercial 60 less 15 is 45, floored at FAIR 50");
  assert.equal(applySizeUnknownPenalty(60, 15, SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL), 50, "the live land/commercial floor is FAIR");
  assert.equal(SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL, FAIR, "the constant is FAIR, so a missing size never drops a land/commercial match off the list");
  assert.equal(applySizeUnknownPenalty(40, 15, FAIR), 25, "already below FAIR: plain");
  assert.equal(applySizeUnknownPenalty(10, 15, FAIR), 0, "never below 0");
  assert.equal(applySizeUnknownPenalty(3, 5, FAIR), 0, "never below 0 under FAIR");
  // The function still honours a null floor (unused in production).
  assert.equal(applySizeUnknownPenalty(60, 15, null), 45, "a null floor would drop 60 to 45");
});

test("the penalty on a pair: a strong 78 residential pair with an unknown size is 73 (fair); a 52 is 50; a 49 is 44; a land 60 is 50 (floored); never below 0", () => {
  const base = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "floor-check" }));
  const at = (score: number) => applySizeGate([{ ...base, score }])[0];
  assert.equal(at(78).score, 73, "strong to fair");
  assert.equal(bandOf(at(78).score), "fair");
  assert.equal(at(52).score, 50, "floored at FAIR");
  assert.equal(at(49).score, 44, "below FAIR: plain");
  const landPair = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), LAND({ id: "land-check", lotSqft: null }));
  const landAt = (score: number) => applySizeGate([{ ...landPair, score }])[0];
  assert.equal(landAt(60).score, 50, "land or commercial: 60 less 15 is 45, floored at FAIR so it stays listed");
  assert.equal(landAt(10).score, 0, "already below FAIR: never below 0");
  assert.equal(landAt(60).sizeUnknown?.points, 15);
  assert.equal(at(78).penalty?.sizeUnknown?.floor, FAIR, "the residential floor is on the penalty");
  assert.equal(landAt(60).penalty?.sizeUnknown?.floor, FAIR, "the land/commercial floor is also FAIR");
  assert.equal(at(78).penalty?.points, 0, "the size points are kept apart from the furnishing and kind points");
});

test("reapplyPenalties after a feedback rescore gives the same result the gate gave: the floor and the land rule both hold", () => {
  const scored = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "fb-floor" }));
  const [sent] = applySizeGate([scored]);
  // The feedback rescores the pair from its parts (its area part drops), so the score is worked out again without the size penalty.
  const parts = { ...sent.parts, area: 0 };
  const total = totalScore(parts);
  const rescored = { ...sent, parts, score: total };
  const [kept] = reapplyPenalties([rescored]);
  assert.equal(kept.score, applySizeUnknownPenalty(total, 5, FAIR), "the residential penalty, floored at FAIR, is back on");
  if (total >= FAIR) assert.ok(kept.score >= FAIR, "never below FAIR because of the penalty alone when it started at or above FAIR");
  // The same pair, with no change, reapplies to the gate's own score.
  const [again] = reapplyPenalties([sent]);
  assert.equal(again.score, sent.score, "an unchanged pair keeps its gate score");
  // A land pair: also floored at FAIR, so the reapplied score stays listed when it started at or above FAIR.
  const land = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), LAND({ id: "fb-land", lotSqft: null }));
  const [landSent] = applySizeGate([{ ...land, score: 60 }]);
  const landParts = { ...landSent.parts, area: 0 };
  const landTotal = totalScore(landParts);
  const [landKept] = reapplyPenalties([{ ...landSent, parts: landParts, score: landTotal }]);
  assert.equal(landKept.score, applySizeUnknownPenalty(landTotal, 15, FAIR), "the land penalty, floored at FAIR, is back on");
  if (landTotal >= FAIR) assert.ok(landKept.score >= FAIR, "a land match that started at or above FAIR stays listed");
});

test("every unconfirmed size's sentence starts with \"Size unconfirmed\" (floor, land only, lot, unclear, range, dotted, same figure)", () => {
  const texts = [
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: undefined })),
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "10.000 sq ft" })),
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "5,000 to 6,000 sq ft" })),
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "24,000 sq ft", sizeBasis: "unclear" })),
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "24,000 sq ft", sizeBasis: "land" })),
    sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "24,000 sq ft", lotSqft: 24_000, propertyKind: "commercial" })),
    sizeGate({ lot: FLOOR(43_560) }, LAND({ lotSqft: null })),
  ];
  for (const g of texts) {
    if (g.verdict !== "unknown") continue;
    assert.ok(g.text.startsWith("Size unconfirmed"), g.text);
    assert.ok(g.text.endsWith(", scored lower"), g.text);
  }
  assert.equal(texts.filter((g) => g.verdict === "unknown").length, 7, "seven unknown reads");
});

test("a size as a range, or with a dot as the thousands separator, is unknown, never a figure (10.000 is not 10 sq ft); 10,000 is still 10,000", () => {
  assert.equal(listingFloorSqft({ squareFeet: "10.000" }), null, "10.000 is not 10");
  assert.equal(listingFloorSqft({ squareFeet: "1.250.000 sq ft" }), null, "1.250.000 is not 1 or 1.25");
  assert.equal(listingFloorSqft({ squareFeet: "5000 to 6000" }), null, "a range is unknown");
  assert.equal(listingFloorSqft({ squareFeet: "5,000 to 6,000 sq ft" }), null, "a range with commas is unknown");
  assert.equal(listingFloorSqft({ squareFeet: "5,000 - 6,000 sq ft" }), null, "a dashed range is unknown");
  assert.equal(listingFloorSqft({ squareFeet: "10,000" }), 10_000, "10,000 is still 10,000");
  assert.equal(listingFloorSqft({ squareFeet: "10,000 sq ft" }), 10_000);
  assert.equal(listingFloorSqft({ squareFeet: "approx 5000" }), null, "approx is unknown (as before)");
  assert.equal(listingFloorSqft({ squareFeet: "tbc" }), null, "tbc is unknown (as before)");
  const dotted = sizeGate({ floor: FLOOR(20_000) }, WAREHOUSE({ squareFeet: "10.000" }));
  assert.equal(dotted.verdict, "unknown", "held as unknown: not out, not a 10 sq ft fail");
  const [kept] = applySizeGate([flexPair("dot", WAREHOUSE({ id: "dot", squareFeet: "10.000" }))]);
  assert.equal(kept.sizeUnknown?.points, 15, "a warehouse ask: the land and commercial penalty");
  assert.ok(kept.reason.includes("Size unconfirmed"), kept.reason);
});

test("an otherwise perfect residential match stays STRONG: 100 becomes 95; at the strong line, 75 becomes 70 and is FAIR", () => {
  const perfect = scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "perfect" }));
  assert.equal(perfect.score, 100, "the fixture is a perfect residential match");
  const [got] = applySizeGate([perfect]);
  assert.equal(got.score, 95);
  assert.equal(bandOf(got.score), "strong");
  assert.equal(emailable([got]).length, 1, "a great match with an unknown size is still emailed");
  const [fair] = applySizeGate([{ ...perfect, score: 75 }]);
  assert.equal(fair.score, 70);
  assert.equal(bandOf(fair.score), "fair", "the boundary: 75 less 5 is FAIR, not STRONG");
});

test("reapplyPenalties keeps the unknown-size points after the agents' feedback rescores the pair from its parts", () => {
  const [sent] = applySizeGate([scoredWith(FLAT_ASK({ floor: FLOOR(1_000) }), FLAT({ id: "fb" }))]);
  // What learnFromFeedback does to a nearby pair marked wrong: the area part drops and the score is worked out again from the parts,
  // which knows nothing of the size penalty. The reapply puts it back.
  const parts = { ...sent.parts, area: 0 };
  const rescored = { ...sent, parts, score: totalScore(parts) };
  assert.equal(rescored.score, totalScore(parts), "the feedback's rescore, without the size penalty");
  const [kept] = reapplyPenalties([rescored]);
  assert.equal(kept.score, totalScore(parts) - 5, "the 5 points are back on");
});

test("a figure a little under (18,000 for 20,000) carries no size penalty and no hold; the score is the same with or without a confirm", () => {
  const pair = flexPair("f", WAREHOUSE({ id: "w18", squareFeet: "18,000 sq ft" }));
  const [sent] = applySizeGate([pair]);
  assert.equal(sent.sizeHold, undefined, "not held");
  assert.equal(sent.score, pair.score, "no penalty for a fit a little under");
  assert.equal(sent.sizeUnknown, undefined);
  assert.equal(sent.penalty, undefined);
  const [confirmed] = applySizeGate([pair], confirmAll);
  assert.equal(confirmed.sizeHold, undefined);
  assert.equal(confirmed.sizeFlex, undefined, "there is no hold for a confirm to clear");
  assert.equal(confirmed.score, pair.score);
});

test("a known size under 70% is still dropped by default, with or without a confirm; a bigger one is never dropped for size", () => {
  assert.equal(SIZE_OUT_PENALTY, null, "the default keeps the drop");
  assert.deepEqual(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "10,000 sq ft" }))]), []);
  assert.deepEqual(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "10,000 sq ft" }))], confirmAll), []);
  assert.equal(applySizeGate([flexPair("a", WAREHOUSE({ squareFeet: "60,000 sq ft" }))]).length, 1, "bigger is kept");
});

test("SIZE_OUT_PENALTY numeric path: null drops a known out size; a number keeps the pair, takes that many points off, with its sentence", () => {
  const small = flexPair("small", WAREHOUSE({ id: "small", squareFeet: "10,000 sq ft" }));
  const tiny = flexPair("tiny", WAREHOUSE({ id: "tiny", squareFeet: "5,000 sq ft" }));
  assert.deepEqual(applySizeGate([small], { outPenalty: null }), [], "null: dropped, as today");
  const [kept] = applySizeGate([tiny], { outPenalty: 10 });
  assert.equal(kept.listing.id, "tiny", "kept");
  assert.equal(kept.score, Math.max(0, tiny.score - 10), "10 points off");
  assert.ok(kept.reason.endsWith("5,000 sq ft is too small for the 20,000 sq ft or more asked"), kept.reason);
  assert.equal(kept.penalty?.points, 10);
  assert.equal(kept.sizeHold, undefined, "not a hold");
  assert.equal(kept.sizeUnknown, undefined, "not an unknown size either: it is a known size out of range");
  const [smallKept] = applySizeGate([small], { outPenalty: 10 });
  assert.ok(smallKept.reason.endsWith("10,000 sq ft is too small for the 20,000 sq ft or more asked"), smallKept.reason);
  assert.equal(smallKept.sizeHold, undefined, "50% of the ask is under 70%: out, not a hold");
  assert.equal(applySizeGate([tiny, small], { outPenalty: 10 }).length, 2);
});

test("a kind-of-space hold is unchanged, and a pair whose use is held gets no size penalty even when its size is unknown", () => {
  const pair = flexPair("u", WAREHOUSE({ id: "unit", title: "Commercial unit, Chaguanas", squareFeet: undefined }));
  const [got] = applySizeGate([pair]);
  assert.equal(got.sizeHold?.kind, "use");
  assert.equal(got.sizeUnknown, undefined, "no unknown-size note on a use-held pair");
  assert.equal(got.score, pair.score, "no size penalty");
  assert.equal(got.penalty, undefined);
  assert.ok(got.reason.endsWith("Kind of space not stated: confirm it is warehouse or storage space before sending"), got.reason);
  assert.equal(emailable([got]).length, 0, "a use hold is never emailed");
});

/* ---------------- a stored size against a search's bounds ---------------- */

test("knownSizeFigure: the min, else the max; null for missing, not above zero, or a range", () => {
  assert.equal(knownSizeFigure({ min: 2000, max: null }), 2000, "a single figure");
  assert.equal(knownSizeFigure({ min: null, max: 5000 }), 5000, "a max alone (up to 5,000) reads as its figure");
  assert.equal(knownSizeFigure({ min: 2000, max: 2000 }), 2000, "min equal to max is one figure");
  assert.equal(knownSizeFigure({ min: 2000, max: 8000 }), null, "a range is not one figure");
  assert.equal(knownSizeFigure({ min: null, max: null }), null, "nothing stated");
  assert.equal(knownSizeFigure({ min: 0, max: null }), null, "not above zero");
  assert.equal(knownSizeFigure(null), null);
  assert.equal(knownSizeFigure(undefined), null);
});

test("sizeFilterVerdict: no bound is fits; unknown is unconfirmed; a known figure outside the bound is out", () => {
  assert.equal(sizeFilterVerdict({ min: 900, max: null }, {}), "fits", "no bound asked");
  assert.equal(sizeFilterVerdict(null, { min: 2000 }), "unconfirmed");
  assert.equal(sizeFilterVerdict({ min: 2000, max: 8000 }, { min: 2000 }), "unconfirmed", "a range is never in range or out");
  assert.equal(sizeFilterVerdict({ min: 2000, max: 8000 }, { max: 1500 }), "unconfirmed");
  assert.equal(sizeFilterVerdict({ min: 2000, max: null }, { min: 2000 }), "fits", "at the bound is in");
  assert.equal(sizeFilterVerdict({ min: 1999, max: null }, { min: 2000 }), "out");
  assert.equal(sizeFilterVerdict({ min: 900, max: null }, { min: 1000, max: 6000 }), "out");
  assert.equal(sizeFilterVerdict({ min: null, max: 1500 }, { max: 1500 }), "fits", "a max-only figure at the max is in");
  assert.equal(sizeFilterVerdict({ min: 12000, max: null }, { max: 6000 }), "out");
  // 10-style bounds: a bound of 10 is a bound of 10, not a unit or a count.
  assert.equal(sizeFilterVerdict({ min: 9, max: null }, { min: 10 }), "out");
  assert.equal(sizeFilterVerdict({ min: 10, max: null }, { min: 10 }), "fits");
});

test("searchSizeFilterVerdict: floor and lot are judged; any out wins, then unconfirmed, else fits", () => {
  const none = {};
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 900 }, none), "fits", "no size filter set");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 2000 }, { minSquareFeet: 2000 }), "fits");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 900 }, { minSquareFeet: 2000 }), "out");
  assert.equal(searchSizeFilterVerdict({}, { minSquareFeet: 2000 }), "unconfirmed", "no floor stated");
  // Lot in acres: 2 acres is 87,120 sq ft; a sq ft lot is taken as it is.
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 87120 }, { minLotSize: 2, lotSizeUnit: "acres" }), "fits");
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 43560 }, { minLotSize: 2, lotSizeUnit: "acres" }), "out");
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 90000 }, { minLotSize: 90000, lotSizeUnit: "sq_ft" }), "fits");
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 43560 }, { maxLotSize: 1, lotSizeUnit: "acres" }), "fits");
  // Both dimensions: an out lot beats an unconfirmed floor; an unconfirmed floor beats a fitting lot.
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: null, lotSqftMin: 43560 }, { minSquareFeet: 2000, minLotSize: 2, lotSizeUnit: "acres" }), "out");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: null, lotSqftMin: 217800 }, { minSquareFeet: 2000, minLotSize: 2, lotSizeUnit: "acres" }), "unconfirmed");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 2000, lotSqftMin: 217800 }, { minSquareFeet: 2000, minLotSize: 2, lotSizeUnit: "acres" }), "fits");
});


test("sizeFilterVerdict and searchSizeFilterVerdict: a from-listing is not excluded by a typed minimum, still excluded by a max below it", () => {
  assert.equal(sizeFilterVerdict({ min: 900, max: null }, { min: 2000 }, true), "fits");
  assert.equal(sizeFilterVerdict({ min: 900, max: null }, { min: 2000 }), "out");
  assert.equal(sizeFilterVerdict({ min: 12000, max: null }, { max: 6000 }, true), "out", "a typed maximum below the smallest figure still excludes");
  assert.equal(sizeFilterVerdict({ min: 900, max: null }, { min: 1000, max: 6000 }, true), "fits", "under the min, inside the max");
  assert.equal(sizeFilterVerdict(null, { min: 2000 }, true), "unconfirmed", "unknown stays unconfirmed");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 900, sizeIsFrom: true }, { minSquareFeet: 2000 }), "fits");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 900 }, { minSquareFeet: 2000 }), "out");
  assert.equal(searchSizeFilterVerdict({ floorSqftMin: 12000, sizeIsFrom: true }, { maxSquareFeet: 6000 }), "out");
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 43560, sizeIsFrom: true }, { minLotSize: 2, lotSizeUnit: "acres" }), "fits");
  assert.equal(searchSizeFilterVerdict({ lotSqftMin: 43560, sizeIsFrom: true }, { maxLotSize: 0.5, lotSizeUnit: "acres" }), "out");
  // A from-listing with no floor stated is still unconfirmed against a floor minimum.
  assert.equal(searchSizeFilterVerdict({ sizeIsFrom: true }, { minSquareFeet: 2000 }), "unconfirmed");
});


test("confirmedSizeFirst: a stable partition, confirmed rows first, unchanged when none are unconfirmed", () => {
  const rows = [
    { id: "a", u: true },
    { id: "b", u: false },
    { id: "c", u: true },
    { id: "d", u: false },
  ];
  assert.deepEqual(confirmedSizeFirst(rows, (r) => r.u).map((r) => r.id), ["b", "d", "a", "c"]);
  assert.deepEqual(confirmedSizeFirst([{ id: "x", u: false }], (r) => r.u).map((r) => r.id), ["x"]);
});

/* ---------------- the guards: a stated maximum (a) and the no-budget cap (b) ---------------- */

/** A scored pair for the ask given (the size and budget as the test sets them) against one listing, as applySizeGate reads it. */
const guardPair = (over: Partial<AutomatchAsk>, listing: Listing): AutomatchPair => {
  const ask = ASK({ id: "guard-ask", ...over });
  return { ...scorePair(ask, listing, { areaRelation: "same", now: NOW }), ask, listing, areaRelation: "same" };
};

test("a stated maximum is a hard limit (a): up to 1,500 sq ft against a 10,000 sq ft listing is out, and applySizeGate drops the pair", () => {
  assert.deepEqual(sizeGate({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ squareFeet: "10,000 sq ft" })), { verdict: "out", text: "10,000 sq ft is bigger than the most asked (up to 1,500 sq ft)" });
  assert.deepEqual(applySizeGate([guardPair({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ id: "big", squareFeet: "10,000 sq ft" }))]), []);
});

test("a stated maximum (a): a figure at or below it is unaffected: 1,500 and 1,000 fit against up to 1,500 sq ft", () => {
  assert.equal(sizeGate({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ squareFeet: "1,500 sq ft" })).verdict, "fits");
  assert.equal(sizeGate({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ squareFeet: "1,000 sq ft" })).verdict, "fits");
});

test("a range top (a): 10,000 to 12,000 sq ft: 12,000 fits, 12,001 is out", () => {
  const ask = { floor: FLOOR(10_000, 12_000) };
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "12,000 sq ft" })).verdict, "fits");
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "12,001 sq ft" })).verdict, "out");
});

test("a lot range and a lot maximum (a): 1 to 2 acres: 87,120 fits, 87,121 is out; up to 1 acre: 50,000 is out", () => {
  const ask = { lot: FLOOR(43_560, 87_120) };
  assert.equal(sizeGate(ask, LAND({ lotSqft: 87_120 })).verdict, "fits");
  assert.equal(sizeGate(ask, LAND({ lotSqft: 87_121 })).verdict, "out");
  assert.equal(sizeGate({ lot: FLOOR(null, 43_560) }, LAND({ lotSqft: 50_000 })).verdict, "out");
});

test("a stated maximum (a): a listing with no usable floor area stays unknown (scored lower, not out)", () => {
  assert.equal(sizeGate({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ squareFeet: undefined })).verdict, "unknown");
  assert.equal(sizeGate({ floor: FLOOR(null, 1_500) }, WAREHOUSE({ squareFeet: "approx. big" })).verdict, "unknown");
});

test("a 'from' listing (a): a smallest unit of 12,000 sq ft against a 10,000 sq ft maximum is out; 9,000 is a fit", () => {
  const ask = { floor: FLOOR(null, 10_000) };
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "12,000 sq ft", sizeIsFrom: true })).verdict, "out");
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "9,000 sq ft", sizeIsFrom: true })).verdict, "fits");
});

test("no budget (b): 5,000 sq ft asked, 15,000 fits and 15,001 is out, with the staff sentence", () => {
  const ask = { floor: FLOOR(5_000), budget: null };
  assert.equal(sizeGate(ask, WAREHOUSE({ squareFeet: "15,000 sq ft" })).verdict, "fits");
  assert.deepEqual(sizeGate(ask, WAREHOUSE({ squareFeet: "15,001 sq ft" })), { verdict: "out", text: "15,001 sq ft is more than 3 times the 5,000 sq ft or more asked, and no budget was given" });
});

test("no budget as 0 caps too (b): 15,001 against 5,000 is out for a budget of 0", () => {
  assert.equal(sizeGate({ floor: FLOOR(5_000), budget: 0 }, WAREHOUSE({ squareFeet: "15,001 sq ft" })).verdict, "out");
});

test("a budget given (b): a positive budget turns the cap off: 21,664 sq ft against 5,000 still fits", () => {
  assert.equal(sizeGate({ floor: FLOOR(5_000), budget: 90_000 }, WAREHOUSE({ squareFeet: "21,664 sq ft" })).verdict, "fits");
  assert.equal(applySizeGate([guardPair({ floor: FLOOR(5_000), budget: 90_000 }, WAREHOUSE({ id: "fits-big", squareFeet: "21,664 sq ft" }))]).length, 1);
});

test("a budget left out is no cap (b): the caller did not say, so 60,000 against 5,000 fits, with budget omitted or undefined", () => {
  assert.equal(sizeGate({ floor: FLOOR(5_000) }, WAREHOUSE({ squareFeet: "60,000 sq ft" })).verdict, "fits");
  assert.equal(sizeGate({ floor: FLOOR(5_000), budget: undefined }, WAREHOUSE({ squareFeet: "60,000 sq ft" })).verdict, "fits");
});

test("the no-budget cap for lots (b): SIZE_NO_BUDGET_CAP is 3; 1 acre with no budget: 3 acres fits, one sq ft more is out; a budget turns it off", () => {
  assert.equal(SIZE_NO_BUDGET_CAP, 3);
  assert.equal(sizeGate({ lot: FLOOR(43_560), budget: null }, LAND({ lotSqft: 130_680 })).verdict, "fits");
  assert.equal(sizeGate({ lot: FLOOR(43_560), budget: null }, LAND({ lotSqft: 130_681 })).verdict, "out");
  assert.equal(sizeGate({ lot: FLOOR(43_560), budget: 2_000_000 }, LAND({ lotSqft: 130_681 })).verdict, "fits", "a budget given: no cap");
});

test("the cap needs a least (b): 'up to' alone with no budget is not capped by 3 times; only the stated maximum applies", () => {
  assert.equal(sizeGate({ floor: FLOOR(null, 20_000), budget: null }, WAREHOUSE({ squareFeet: "19,000 sq ft" })).verdict, "fits");
  assert.equal(sizeGate({ floor: FLOOR(null, 20_000), budget: null }, WAREHOUSE({ squareFeet: "20,001 sq ft" })).verdict, "out");
});

test("the stated maximum is checked before the cap (b): a range 10,000 to 12,000 with no budget: 12,001 says bigger than the most asked", () => {
  assert.deepEqual(sizeGate({ floor: FLOOR(10_000, 12_000), budget: null }, WAREHOUSE({ squareFeet: "12,001 sq ft" })), {
    verdict: "out",
    text: "12,001 sq ft is bigger than the most asked (10,000 sq ft to 12,000 sq ft)",
  });
  assert.equal(sizeGate({ floor: FLOOR(10_000, 12_000), budget: null }, WAREHOUSE({ squareFeet: "12,000 sq ft" })).verdict, "fits", "12,000 is under three times 10,000");
});

test("applySizeGate (b): a pair with no budget is dropped when it is over 3 times the size asked; with a budget it is kept", () => {
  assert.deepEqual(applySizeGate([guardPair({ floor: FLOOR(5_000), budget: null }, WAREHOUSE({ id: "huge", squareFeet: "15,001 sq ft" }))]), []);
  assert.equal(applySizeGate([guardPair({ floor: FLOOR(5_000), budget: 90_000 }, WAREHOUSE({ id: "kept", squareFeet: "15,001 sq ft" }))]).length, 1);
});
