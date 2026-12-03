import assert from "node:assert/strict";
import { test } from "node:test";
import { askSpaceUse, listingSpaceUses, spaceUseGate, spaceUsesNamed } from "../flow/space-use.ts";
import type { Listing } from "../flow/source.ts";

/**
 * The kind of commercial space (flow/space-use.ts): warehouse and office asks. Invented listings only; nothing here sends or calls.
 */

const UNIT = (over: Partial<Listing> = {}): Listing => ({
  id: "unit-1",
  title: "Commercial unit, Chaguanas",
  listingType: "rent",
  area: "Chaguanas",
  price: 60_000,
  currency: "TTD",
  beds: 0,
  baths: 0,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/unit-chaguanas",
  propertyKind: "commercial",
  ...over,
});

const WAREHOUSE_ASK = { type: "commercial", text: "Looking for about 20,000 sq ft warehouse space in Chaguanas" };
const OFFICE_ASK = { type: "commercial", text: "Need office space in Port of Spain, about 2,000 sq ft" };

test("spaceUsesNamed: the word lists, whole words, case-insensitive", () => {
  assert.deepEqual([...spaceUsesNamed("Warehouse, Chaguanas")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("WAREHOUSES and warehousing")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("industrial estate")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("secure storage")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("distribution center, or distribution centre")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("bonded factory")], ["warehouse"]);
  assert.deepEqual([...spaceUsesNamed("Office building, Port of Spain")], ["office"]);
  assert.deepEqual([...spaceUsesNamed("Shoppes at Hope")], ["retail"]);
  assert.deepEqual([...spaceUsesNamed("showroom and storefront")], ["retail"]);
  assert.deepEqual([...spaceUsesNamed("a workshop and a shopping plaza")], [], "shop inside another word is not a shop");
  assert.deepEqual([...spaceUsesNamed("Edward St, Port of Spain")], []);
});

test("askSpaceUse: a warehouse ask (storage counts) and an office ask; null when both are named, retail is named, or the ask is not commercial", () => {
  assert.equal(askSpaceUse(WAREHOUSE_ASK), "warehouse");
  assert.equal(askSpaceUse({ type: "commercial", text: "need storage space, 5,000 sq ft" }), "warehouse", "storage makes a warehouse ask");
  assert.equal(askSpaceUse({ type: "warehouse", text: "" }), "warehouse", "a warehouse type with no text reads the type");
  assert.equal(askSpaceUse(OFFICE_ASK), "office");
  assert.equal(askSpaceUse({ type: "commercial", text: "warehouse or office" }), null, "names both: no use check");
  assert.equal(askSpaceUse({ type: "commercial", text: "warehouse with a shop front" }), null, "names retail too: no use check");
  assert.equal(askSpaceUse({ type: "commercial", text: "commercial space" }), null, "names none: no use check");
  assert.equal(askSpaceUse({ type: "apartment", text: "2 bed apartment" }), null, "not commercial: no use check");
  assert.equal(askSpaceUse({ type: "apartment", text: "office nearby" }), null, "a residential ask is not checked for the word office");
});

test("listingSpaceUses: the CRM style, union the title's words; features and usage never decide", () => {
  assert.deepEqual([...listingSpaceUses(UNIT({ style: "warehouse", title: "Yard, Chaguanas" }))], ["warehouse"]);
  assert.deepEqual([...listingSpaceUses(UNIT({ style: "office-space", title: "Edward St, Port of Spain" }))], ["office"]);
  assert.deepEqual([...listingSpaceUses(UNIT({ style: "office-building", title: "Edward St" }))], ["office"]);
  assert.deepEqual([...listingSpaceUses(UNIT({ style: "venue", title: "Event hall, Maraval" }))], [], "a venue says nothing");
  assert.deepEqual(
    [...listingSpaceUses(UNIT({ style: "warehouse", title: "Warehouse and offices, Chaguanas" }))].sort(),
    ["office", "warehouse"],
    "a conflict gives both, so it never excludes on a conflict",
  );
  // The only space feature is on warehouses with an office section, and usage is residential/commercial/agricultural: neither decides.
  assert.deepEqual(
    [...listingSpaceUses(UNIT({ style: null, title: "Yard, Chaguanas", features: ["office_space"], usage: "commercial" }))],
    [],
    "office_space and commercial usage name no use",
  );
});

test("warehouse ask: a warehouse listing fits; office space and shop or retail space are out; a listing with no use words is held for the agent", () => {
  const ask = WAREHOUSE_ASK;
  assert.deepEqual(spaceUseGate(ask, UNIT({ style: "warehouse", title: "Warehouse, Chaguanas" })), { verdict: "fits", text: "warehouse space as asked" });
  assert.deepEqual(spaceUseGate(ask, UNIT({ style: "office-space", title: "Edward St, Port of Spain" })), {
    verdict: "out",
    text: "office space, not the warehouse asked",
  });
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Office building, Port of Spain" })), { verdict: "out", text: "office space, not the warehouse asked" });
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Shoppes at Hope" })), { verdict: "out", text: "retail space, not the warehouse asked" });
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Commercial unit, Chaguanas" })), {
    verdict: "held",
    hold: { kind: "use", text: "Kind of space not stated: confirm it is warehouse or storage space before sending" },
  });
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Warehouse and offices, Chaguanas" })), { verdict: "fits", text: "warehouse space as asked" });
});

test("office ask: an office listing fits; a warehouse is out; retail-only is left alone; no use words is held", () => {
  const ask = OFFICE_ASK;
  assert.deepEqual(spaceUseGate(ask, UNIT({ style: "office-building", title: "Edward St, Port of Spain" })), { verdict: "fits", text: "office space as asked" });
  assert.deepEqual(spaceUseGate(ask, UNIT({ style: "warehouse", title: "Warehouse, Chaguanas" })), { verdict: "out", text: "a warehouse, not the office space asked" });
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Shoppes at Hope" })), { verdict: "none" }, "retail can be office-like: not touched");
  assert.deepEqual(spaceUseGate(ask, UNIT({ title: "Commercial unit, Port of Spain" })), {
    verdict: "held",
    hold: { kind: "use", text: "Kind of space not stated: confirm it is office space before sending" },
  });
});

test("a mixed listing for an office ask: office and warehouse is a fit (the office is there); warehouse and retail is out", () => {
  assert.equal(spaceUseGate(OFFICE_ASK, UNIT({ title: "Warehouse and offices, Chaguanas" })).verdict, "fits");
  assert.equal(spaceUseGate(OFFICE_ASK, UNIT({ title: "Warehouse with a shop, Chaguanas" })).verdict, "out");
});

test("no use check: a residential listing, a land listing, a non-commercial ask, or an ask naming both kinds", () => {
  assert.deepEqual(spaceUseGate(WAREHOUSE_ASK, UNIT({ propertyKind: "rental", title: "Flat, Westmoorings", style: "house" })), { verdict: "none" });
  assert.deepEqual(spaceUseGate(WAREHOUSE_ASK, UNIT({ propertyKind: "land", title: "Land, Maraval" })), { verdict: "none" }, "a land listing is the kind check's");
  assert.deepEqual(spaceUseGate({ type: "apartment", text: "2 bed apartment" }, UNIT({ style: "warehouse", title: "Warehouse" })), { verdict: "none" });
  assert.deepEqual(spaceUseGate({ type: "commercial", text: "warehouse or office" }, UNIT({ title: "Commercial unit" })), { verdict: "none" });
});
