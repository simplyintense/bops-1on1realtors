import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FURNISHING_MISMATCH_PENALTY,
  furnishingMismatchPenalty,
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
  assert.equal(parseFurnishing("F/F/E"), "furnished");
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

test("parseFurnishing: empty, unknown, and ambiguous wording is unknown", () => {
  assert.equal(parseFurnishing(null), "unknown");
  assert.equal(parseFurnishing(""), "unknown");
  assert.equal(parseFurnishing("   "), "unknown");
  assert.equal(parseFurnishing("parking, pool, pets ok"), "unknown");
  assert.equal(parseFurnishing("furnished or unfurnished"), "unknown");
  assert.equal(parseFurnishing("unfurnished / furnished"), "unknown");
  assert.equal(parseFurnishing("semi-furnished or unfurnished"), "unknown");
  assert.equal(parseFurnishing("UF or SF"), "unknown");
  assert.equal(parseFurnishing("FF or SF"), "unknown");
  assert.equal(parseFurnishing("ff/sf in the usual west"), "unknown");
  assert.equal(parseFurnishing("UF/Semi or FF"), "unknown");
  assert.equal(parseFurnishing("fully furnished or semi furnished"), "unknown");
  assert.equal(parseFurnishing("some furniture"), "unknown");
});

test("parseFurnishing: FF and SS are standalone; OFF does not count as FF; SF after a number is square feet", () => {
  assert.equal(parseFurnishing("OFF"), "unknown");
  assert.equal(parseFurnishing("office"), "unknown");
  assert.equal(parseFurnishing("pass"), "unknown");
  assert.equal(parseFurnishing("Commercial space 10,000 to 25,000 sf of office"), "unknown");
  assert.equal(parseFurnishing("3000 sf of office space"), "unknown");
  assert.equal(parseFurnishing("2000sf warehouse"), "unknown");
});

test("furnishingMismatchPenalty: rental mismatch is 10 either way; same-state, semi, unknown and sales are 0", () => {
  const mixed = furnishingMismatchPenalty("rent", "furnished", "Unfurnished");
  assert.equal(mixed.points, FURNISHING_MISMATCH_PENALTY);
  assert.equal(mixed.points, 10);
  assert.equal(mixed.text, "furnished ask vs unfurnished listing");

  const otherWay = furnishingMismatchPenalty("rent", "not furnished", "Fully furnished");
  assert.equal(otherWay.points, 10);
  assert.equal(otherWay.text, "unfurnished ask vs furnished listing");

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

test("scorePair: a rental furnished/unfurnished mismatch drops 10 below the same pair when both are furnished", () => {
  const same = score({ furnishing: "fully furnished" }, { furnishing: "Fully furnished" });
  const mixed = score({ furnishing: "fully furnished" }, { furnishing: "Unfurnished" });
  const otherWay = score({ furnishing: "unfurnished" }, { furnishing: "FF" });
  const unfurnishedSame = score({ furnishing: "unfurnished" }, { furnishing: "unfurnished" });

  assert.equal(same.score, 100);
  assert.equal(unfurnishedSame.score, 100, "unfurnished to unfurnished stays as today");
  assert.equal(mixed.score, 90);
  assert.equal(otherWay.score, 90);
  assert.equal(same.score - mixed.score, 10);
  assert.match(mixed.reason, /furnished ask vs unfurnished listing/);
  assert.match(otherWay.reason, /unfurnished ask vs furnished listing/);
  assert.doesNotMatch(same.reason, /furnished ask vs unfurnished|unfurnished ask vs furnished/);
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
  assert.equal(parseFurnishing("F/F/E Westmoorings apartment"), "furnished");
  assert.equal(parseFurnishing("Good Morning everyone I’m looking for an UF 3 bedroom *house* in Cunupia. Must be *modern*. Budget $7000"), "unfurnished");
  assert.equal(parseFurnishing("Looking for a 2 bedroom unfurnished in st james. Budget $4500.00/$5000.00"), "unfurnished");
  assert.equal(parseFurnishing("RENTAL SEARCH / Looking for a Semi Furnished apartment, townhouse or house up to $10,500"), "semi");
  assert.equal(parseFurnishing("3 br, sf or uf unit"), "unknown");
  assert.equal(parseFurnishing("Urgently looking for a 2 bedroom apartment / FF or SF / $5500- $6000"), "unknown");
  assert.equal(parseFurnishing("Good morning looking for a 2 bed kid friendly ff/sf in the usual west, early diego, glencoe areas. Budget $5500"), "unknown");
  assert.equal(parseFurnishing("Looking for a 2 bedroom fully furnished or semi furnished apartment for 2 young ladies."), "unknown");
  assert.equal(parseFurnishing("Commercial Rental Search / Looking for Commercial Building 10,000 to 25,000 sf of office space"), "unknown");
});
