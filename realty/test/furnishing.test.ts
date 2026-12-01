import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FURNISHING_FLEXIBLE_TAG,
  FURNISHING_LABELS,
  FURNISHING_MISMATCH_PENALTY,
  FURNISHING_MISMATCH_SCORE_CAP,
  furnishingLabel,
  furnishingMismatchPenalty,
  listingIsFurnishingFlexible,
  parseFurnishing,
} from "../flow/furnishing.ts";
import { askOf, scorePair, type AutomatchAsk } from "../flow/automatch.ts";
import type { Listing } from "../flow/source.ts";

/**
 * Furnished vs unfurnished rental scoring: the parser, the mismatch penalty (either direction),
 * and the cases that stay unchanged (semi, unknown, same-state, sales). Invented data only.
 */

const NOW = new Date("2026-11-14T12:00:00.000Z");

test("parseFurnishing: furnished, fully furnished, and standalone FF", () => {
  assert.equal(parseFurnishing("furnished"), "furnished");
  assert.equal(parseFurnishing("Fully furnished"), "furnished");
  assert.equal(parseFurnishing("FULLY FURNISHED apartment"), "furnished");
  assert.equal(parseFurnishing("FF"), "furnished");
  assert.equal(parseFurnishing("ff preferred"), "furnished");
  assert.equal(parseFurnishing("Looking for an FF 2-bed"), "furnished");
  assert.equal(parseFurnishing("F/F apartment"), "furnished");
  assert.equal(parseFurnishing("full furnished"), "furnished");
});

test("parseFurnishing: unfurnished, not furnished, and un-furnished", () => {
  assert.equal(parseFurnishing("unfurnished"), "unfurnished");
  assert.equal(parseFurnishing("Unfurnished"), "unfurnished");
  assert.equal(parseFurnishing("un-furnished"), "unfurnished");
  assert.equal(parseFurnishing("not furnished"), "unfurnished");
  assert.equal(parseFurnishing("is not furnished"), "unfurnished");
  assert.equal(parseFurnishing("not fully furnished"), "unfurnished");
  assert.equal(parseFurnishing("UF"), "unfurnished");
  assert.equal(parseFurnishing("U/F 2 bed"), "unfurnished");
  assert.equal(parseFurnishing("an UF 3 bedroom house"), "unfurnished");
  assert.equal(parseFurnishing("floorunfurnished"), "unfurnished");
});

test("parseFurnishing: semi, partly, partially, and standalone SS", () => {
  assert.equal(parseFurnishing("semi-furnished"), "semi");
  assert.equal(parseFurnishing("Semi furnished"), "semi");
  assert.equal(parseFurnishing("semifurnished"), "semi");
  assert.equal(parseFurnishing("partly furnished"), "semi");
  assert.equal(parseFurnishing("partially furnished"), "semi");
  assert.equal(parseFurnishing("SS"), "semi");
  assert.equal(parseFurnishing("ss ok"), "semi");
  assert.equal(parseFurnishing("2 bed SS apt"), "semi");
  assert.equal(parseFurnishing("SF"), "semi");
  assert.equal(parseFurnishing("S/F"), "semi");
  assert.equal(parseFurnishing("S|F"), "semi");
  assert.equal(parseFurnishing("3 br, SF unit"), "semi");
  assert.equal(parseFurnishing("part furnished"), "semi");
});

test("parseFurnishing: empty and no signal is unknown; more than one state is flexible", () => {
  assert.equal(parseFurnishing(null), "unknown");
  assert.equal(parseFurnishing(""), "unknown");
  assert.equal(parseFurnishing("   "), "unknown");
  assert.equal(parseFurnishing("parking, pool, pets ok"), "unknown");
  assert.equal(parseFurnishing("some furniture"), "unknown");
  assert.equal(parseFurnishing("furnished or unfurnished"), "flexible");
  assert.equal(parseFurnishing("unfurnished / furnished"), "flexible");
  assert.equal(parseFurnishing("semi-furnished or unfurnished"), "flexible");
  assert.equal(parseFurnishing("UF or SF"), "flexible");
  assert.equal(parseFurnishing("FF or SF"), "flexible");
  assert.equal(parseFurnishing("ff/sf in the usual west"), "flexible");
  assert.equal(parseFurnishing("UF/Semi or FF"), "flexible");
  assert.equal(parseFurnishing("fully furnished or semi furnished"), "flexible");
});

test("parseFurnishing: FF and SS are standalone; OFF does not count as FF; SF after a number is square feet", () => {
  assert.equal(parseFurnishing("OFF"), "unknown");
  assert.equal(parseFurnishing("office"), "unknown");
  assert.equal(parseFurnishing("pass"), "unknown");
  assert.equal(parseFurnishing("Commercial space 10,000 to 25,000 sf of office"), "unknown");
  assert.equal(parseFurnishing("3000 sf of office space"), "unknown");
  assert.equal(parseFurnishing("2000sf warehouse"), "unknown");
});

test("furnishingMismatchPenalty: rental mismatch is 15 either way; same-state, semi, unknown and sales are 0", () => {
  const mixed = furnishingMismatchPenalty("rent", "furnished", "Unfurnished");
  assert.equal(mixed.points, FURNISHING_MISMATCH_PENALTY);
  assert.equal(mixed.points, 15);
  assert.equal(mixed.text, "FF ask vs UF listing");

  const otherWay = furnishingMismatchPenalty("rent", "not furnished", "Fully furnished");
  assert.equal(otherWay.points, 15);
  assert.equal(otherWay.text, "UF ask vs FF listing");

  assert.equal(furnishingMismatchPenalty("rent", "FF", "fully furnished").points, 0, "furnished to furnished");
  assert.equal(furnishingMismatchPenalty("rent", "unfurnished", "unfurnished").points, 0, "unfurnished to unfurnished");
  assert.equal(furnishingMismatchPenalty("rent", "SS", "semi-furnished").points, 0, "semi to semi");
  assert.equal(furnishingMismatchPenalty("rent", "furnished", "semi-furnished").points, 0, "semi vs furnished: no penalty");
  assert.equal(furnishingMismatchPenalty("rent", "unfurnished", "partly furnished").points, 0, "semi vs unfurnished: no penalty");
  assert.equal(furnishingMismatchPenalty("rent", null, "furnished").points, 0, "unknown ask");
  assert.equal(furnishingMismatchPenalty("rent", "furnished", null).points, 0, "unknown listing");
  assert.equal(furnishingMismatchPenalty("sale", "furnished", "unfurnished").points, 0, "sales are unchanged");
  assert.equal(furnishingMismatchPenalty("sale", "furnished", "unfurnished").text, null);
});

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-1",
  area: "Westmoorings",
  beds: 2,
  budget: 9000,
  currency: "TTD",
  type: "apartment",
  listingType: "rent",
  lastSeenAt: NOW.toISOString(),
  ...over,
});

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

const score = (ask: Partial<AutomatchAsk>, listing: Partial<Listing>) =>
  scorePair(ASK(ask), LISTING(listing), { areaRelation: "same", now: NOW });

test("scorePair: a rental furnished/unfurnished mismatch drops 15 and is capped below a strong match", () => {
  const same = score({ furnishing: "fully furnished" }, { furnishing: "Fully furnished" });
  const mixed = score({ furnishing: "fully furnished" }, { furnishing: "Unfurnished" });
  const otherWay = score({ furnishing: "unfurnished" }, { furnishing: "FF" });
  const unfurnishedSame = score({ furnishing: "unfurnished" }, { furnishing: "unfurnished" });

  assert.equal(same.score, 100);
  assert.equal(unfurnishedSame.score, 100, "unfurnished to unfurnished stays as today");
  assert.equal(mixed.score, 74);
  assert.match(mixed.reason, /cannot reach a strong match/);
  assert.equal(otherWay.score, 74);
  assert.ok(same.score - mixed.score >= 15, "penalty plus cap");
  assert.match(mixed.reason, /FF ask vs UF listing/);
  assert.match(otherWay.reason, /UF ask vs FF listing/);
  assert.doesNotMatch(same.reason, /FF ask vs UF|UF ask vs FF/);
});

test("scorePair: unknown, semi, and sales do not change the score", () => {
  const plain = score({}, {});
  assert.equal(plain.score, 100);
  assert.equal(score({ furnishing: "furnished" }, {}).score, 100, "listing unknown");
  assert.equal(score({}, { furnishing: "unfurnished" }).score, 100, "ask unknown");
  assert.equal(score({ furnishing: "SS" }, { furnishing: "fully furnished" }).score, 100);
  assert.equal(score({ listingType: "sale", furnishing: "furnished" }, { listingType: "sale", price: 9000, furnishing: "unfurnished" }).score, 100);
});

test("askOf: notes and original text are the ask's furnishing wording", () => {
  const row = {
    id: "r",
    area: "Westmoorings",
    development: null,
    beds: 2,
    price: 9000,
    currency: "TTD",
    type: "apartment",
    listingType: "rent",
    lastSentAt: NOW.toISOString(),
  };
  assert.equal(askOf(row)?.furnishing, undefined);
  assert.equal(askOf({ ...row, originalText: "Looking for a 2 bed, not furnished" })?.furnishing, "Looking for a 2 bed, not furnished");
  assert.equal(askOf({ ...row, notes: "FF preferred" })?.furnishing, "FF preferred");
  assert.equal(askOf({ ...row, furnishing: "Unfurnished" })?.furnishing, "Unfurnished");
});

test("parseFurnishing: wording from the rental-demand pull is read correctly", () => {
  assert.equal(parseFurnishing("Looking for a 2 bed REntal in glencoe or nearby for $7K FF."), "furnished");
  assert.equal(parseFurnishing("*RENTAL SEARCH:* / Looking for a FF 1-bed unit for an expat in POS. / Budget up to $8k."), "furnished");
  assert.equal(parseFurnishing("F/F/E Westmoorings apartment"), "ffe");
  assert.equal(parseFurnishing("Good Morning everyone I’m looking for an UF 3 bedroom *house* in Cunupia. Must be *modern*. Budget $7000"), "unfurnished");
  assert.equal(parseFurnishing("Looking for a 2 bedroom unfurnished in st james. Budget $4500.00/$5000.00"), "unfurnished");
  assert.equal(parseFurnishing("RENTAL SEARCH / Looking for a Semi Furnished apartment, townhouse or house up to $10,500"), "semi");
  assert.equal(parseFurnishing("3 br, sf or uf unit"), "flexible");
  assert.equal(parseFurnishing("Urgently looking for a 2 bedroom apartment / FF or SF / $5500- $6000"), "flexible");
  assert.equal(parseFurnishing("Good morning looking for a 2 bed kid friendly ff/sf in the usual west, early diego, glencoe areas. Budget $5500"), "flexible");
  assert.equal(parseFurnishing("Looking for a 2 bedroom fully furnished or semi furnished apartment for 2 young ladies."), "flexible");
  assert.equal(parseFurnishing("Commercial Rental Search / Looking for Commercial Building 10,000 to 25,000 sf of office space"), "unknown");
});

test("parseFurnishing: FFE is its own kind, distinct from FF", () => {
  assert.equal(parseFurnishing("FFE"), "ffe");
  assert.equal(parseFurnishing("F/F/E"), "ffe");
  assert.equal(parseFurnishing("F.F.E"), "ffe");
  assert.equal(parseFurnishing("FF/E"), "ffe");
  assert.equal(parseFurnishing("FF | FE"), "ffe");
  assert.equal(parseFurnishing("FF|FE"), "ffe");
  assert.equal(parseFurnishing("fully furnished and equipped"), "ffe");
  assert.equal(parseFurnishing("fully furnished & equipped"), "ffe");
  assert.equal(parseFurnishing("furnished and equipped"), "ffe");
  assert.equal(parseFurnishing("fully equipped and furnished"), "ffe");
  assert.equal(parseFurnishing("Fully furnished, fully equipped 2 bed"), "ffe", "fully equipped next to fully furnished is FFE");
  assert.equal(parseFurnishing("FF, fully equipped"), "ffe");
  assert.equal(parseFurnishing("fully equipped kitchen, no other details"), "unknown", "fully equipped alone is not FFE");
  assert.equal(parseFurnishing("F/F apartment"), "furnished", "plain F/F stays FF");
  assert.equal(parseFurnishing("FF or FFE"), "flexible");
  assert.equal(furnishingLabel("ffe"), "FFE · Fully furnished & equipped");
  assert.equal(FURNISHING_LABELS.furnished, "FF · Fully furnished");
  assert.equal(FURNISHING_LABELS.semi, "SF · Semi-furnished");
  assert.equal(FURNISHING_LABELS.unfurnished, "UF · Unfurnished");
});

test("furnishingMismatchPenalty: FF and FFE score the same both ways; FFE vs UF is 15", () => {
  const satisfied = furnishingMismatchPenalty("rent", "FF", "F/F/E");
  assert.equal(satisfied.points, 0, "FFE listing vs FF ask");
  assert.equal(satisfied.text, null);
  const short = furnishingMismatchPenalty("rent", "fully furnished and equipped", "Fully furnished");
  assert.equal(short.points, 0, "FFE ask vs FF listing");
  assert.equal(short.text, null);
  const vsUf = furnishingMismatchPenalty("rent", "FFE", "unfurnished");
  assert.equal(vsUf.points, 15);
  assert.equal(vsUf.text, "FFE ask vs UF listing");
  const ufVsFfe = furnishingMismatchPenalty("rent", "UF", "furnished and equipped");
  assert.equal(ufVsFfe.points, 15);
  assert.equal(ufVsFfe.text, "UF ask vs FFE listing");
  assert.equal(furnishingMismatchPenalty("rent", "FFE", "F/F/E").points, 0, "FFE to FFE");
  assert.equal(furnishingMismatchPenalty("rent", "FFE", "SF").points, 0);
  assert.equal(furnishingMismatchPenalty("rent", "FF or SF", "unfurnished").points, 0, "flexible is no penalty");
});

test("scorePair: FF and FFE score the same both ways; FFE vs UF is capped below strong", () => {
  const ffFf = score({ furnishing: "FF" }, { furnishing: "fully furnished" });
  const ffFfe = score({ furnishing: "FF" }, { furnishing: "F/F/E" });
  const ffeFf = score({ furnishing: "fully furnished and equipped" }, { furnishing: "FF" });
  const ffeUf = score({ furnishing: "FFE" }, { furnishing: "unfurnished" });
  assert.equal(ffFf.score, 100);
  assert.equal(ffFfe.score, 100, "FFE listing vs FF ask");
  assert.equal(ffeFf.score, 100, "FFE ask vs FF listing");
  assert.doesNotMatch(ffeFf.reason, /FFE ask vs FF listing/);
  assert.equal(ffeUf.score, 74);
  assert.match(ffeUf.reason, /cannot reach a strong match/);
  assert.match(ffeUf.reason, /FFE ask vs UF listing/);
});


test("parseFurnishing: flexible, willing to furnish, and the features tag", () => {
  assert.equal(parseFurnishing("flexible"), "flexible");
  assert.equal(parseFurnishing("Flexibility"), "flexible");
  assert.equal(parseFurnishing("unfurnished, willing to furnish at the right price"), "flexible");
  assert.equal(parseFurnishing("UF but the owner is willing to furnish"), "flexible");
  assert.equal(parseFurnishing("Furnishing flexible"), "flexible");
  assert.equal(parseFurnishing("not willing to furnish, unfurnished"), "unfurnished");
  assert.equal(listingIsFurnishingFlexible({ furnishing: "UF", furnishingFlexible: true }), true);
  assert.equal(listingIsFurnishingFlexible({ furnishing: "UF", amenities: [FURNISHING_FLEXIBLE_TAG] }), true);
  assert.equal(listingIsFurnishingFlexible({ furnishing: "unfurnished" }), false);
});

test("scorePair: a furnishing-flexible listing is not penalised or capped", () => {
  const mismatch = score({ furnishing: "FF" }, { furnishing: "unfurnished" });
  const flagged = score({ furnishing: "FF" }, { furnishing: "unfurnished", furnishingFlexible: true });
  assert.equal(mismatch.score, FURNISHING_MISMATCH_SCORE_CAP);
  assert.ok(flagged.score >= 75, `flexible listing should stay strong, got ${flagged.score}`);
  assert.match(flagged.reason, /furnishing flexible/);
  assert.doesNotMatch(flagged.reason, /cannot reach a strong match/);
});
