import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { automatchPairs, type AutomatchAsk } from "../flow/automatch.ts";
import { furnishedAskMissesListing } from "../flow/furnishing.ts";
import type { Listing } from "../flow/source.ts";

/** A furnished (FF/FFE) rental ask is not paired with an SF or UF listing. Invented data only. */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const AREAS = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }]);

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-1",
  area: "Westmoorings",
  beds: 3,
  budget: 30_000,
  currency: "TTD",
  type: "apartment",
  listingType: "rent",
  lastSeenAt: NOW.toISOString(),
  furnishing: "Looking for a 3 bed apartment, FF",
  ...over,
});

const LISTING = (id: string, over: Partial<Listing> = {}): Listing => ({
  id,
  title: `Test flat ${id}, Westmoorings`,
  listingType: "rent",
  area: "Westmoorings",
  price: 30_000,
  currency: "TTD",
  beds: 3,
  baths: 2,
  agentId: 7,
  status: "active",
  url: `https://1on1realtors.com/property/test-flat-${id}`,
  ...over,
});

const idsFor = async (ask: Partial<AutomatchAsk>, listings: Listing[]) => (await automatchPairs([ASK(ask)], listings, AREAS, NOW)).map((p) => p.listing.id).sort();

test("furnishedAskMissesListing: FF and FFE asks miss SF and UF listings, and nothing else", () => {
  for (const ask of ["FF", "fully furnished", "FFE", "furnished and equipped"]) {
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "SF" }), true, `${ask} vs SF`);
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "UF" }), true, `${ask} vs UF`);
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "FF" }), false, `${ask} vs FF`);
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "FFE" }), false, `${ask} vs FFE`);
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: null }), false, `${ask} vs blank`);
  }
  assert.equal(furnishedAskMissesListing("rent", "FF", { furnishing: "UF", furnishingFlexible: true }), false, "a furnishing-flexible listing stays");
  assert.equal(furnishedAskMissesListing("rent", "FF", { furnishing: "UF", amenities: ["Furnishing flexible"] }), false, "flexible by its features");
  assert.equal(furnishedAskMissesListing("sale", "FF", { furnishing: "UF" }), false, "sales are unchanged");
});

test("furnishedAskMissesListing: asks that are not FF or FFE never exclude", () => {
  for (const ask of ["UF", "SF", "semi-furnished", "FF or SF", "furnished or unfurnished", "", null, undefined]) {
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "SF" }), false, `${String(ask)} vs SF`);
    assert.equal(furnishedAskMissesListing("rent", ask, { furnishing: "UF" }), false, `${String(ask)} vs UF`);
  }
});

test("automatchPairs: an FF ask is paired with the FF, FFE, blank and flexible listings, not with the SF or UF ones", async () => {
  const listings = [
    LISTING("ff", { furnishing: "FF" }),
    LISTING("ffe", { furnishing: "FFE" }),
    LISTING("blank", { furnishing: null }),
    LISTING("flex", { furnishing: "UF", furnishingFlexible: true }),
    LISTING("sf", { furnishing: "SF" }),
    LISTING("uf", { furnishing: "UF" }),
  ];
  assert.deepEqual(await idsFor({}, listings), ["blank", "ff", "ffe", "flex"]);
});

test("automatchPairs: a UF ask, an SF ask and an ask that does not say keep every listing (the UF ask against FF keeps its penalty)", async () => {
  const listings = [LISTING("ff", { furnishing: "FF" }), LISTING("sf", { furnishing: "SF" }), LISTING("uf", { furnishing: "UF" })];
  assert.deepEqual(await idsFor({ furnishing: "Need a 3 bed, unfurnished" }, listings), ["ff", "sf", "uf"]);
  assert.deepEqual(await idsFor({ furnishing: "Need a 3 bed, semi-furnished" }, listings), ["ff", "sf", "uf"]);
  assert.deepEqual(await idsFor({ furnishing: "Need a 3 bed apartment" }, listings), ["ff", "sf", "uf"]);
  const ufAsk = await automatchPairs([ASK({ furnishing: "Need a 3 bed, unfurnished" })], listings, AREAS, NOW);
  assert.ok(ufAsk.find((p) => p.listing.id === "ff")!.score <= 74, "UF ask vs FF listing: still capped below strong");
});

test("automatchPairs: sales are unchanged", async () => {
  const listings = [LISTING("sf", { listingType: "sale", price: 3_000_000, furnishing: "SF" })];
  const pairs = await automatchPairs([ASK({ listingType: "sale", budget: 3_000_000, furnishing: "FF" })], listings, AREAS, NOW);
  assert.equal(pairs.length, 1);
});

test("automatchPairs: listing 1059's shape (an FF ask for a 3 bed at its price, the listing marked SF) is no longer a match, and as UF neither", async () => {
  for (const furnishing of ["SF", "UF"]) assert.deepEqual(await idsFor({}, [LISTING("1059", { furnishing })]), []);
});
