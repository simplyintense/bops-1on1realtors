import assert from "node:assert/strict";
import { test } from "node:test";
import { isRentOnlySpace, RENT_ONLY_SPACE_RE } from "../flow/rent-only-space.ts";
import { matchOurListings } from "../flow/match.ts";
import type { Inquiry } from "../flow/engine.ts";
import type { Listing } from "../flow/source.ts";

/** Invented listings only: made-up places and prices. */
const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1",
  title: "Test unit, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 20_000,
  currency: "TTD",
  beds: 0,
  baths: 1,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/test-unit-westmoorings",
  ...over,
});

const COMMERCIAL = { propertyKind: "commercial" as const };

test("the plaza and mall words match on their own, whole words only", () => {
  for (const w of ["Plaza", "Plazas", "Shoppe", "Shoppes", "Mall", "Malls", "Shopping Centre", "Shopping Center", "shopping   plaza", "Shopping Mall", "Shopping Complex", "Shopping Court"]) {
    assert.ok(RENT_ONLY_SPACE_RE.test(`Unit, ${w} - Commercial`), w);
  }
  assert.equal(RENT_ONLY_SPACE_RE.test("Mallard Heights, Arima"), false, "Mallard is not a mall");
  assert.equal(RENT_ONLY_SPACE_RE.test("Plazaview Heights, Arima"), false, "Plazaview is not a plaza");
  assert.equal(RENT_ONLY_SPACE_RE.test("Shopping Street, Arima"), false, "shopping alone is not a mall");
});

test("isRentOnlySpace: the title names a plaza or mall, the listing is commercial, and the title does not say for sale", () => {
  const table: [string, Partial<Listing>, boolean][] = [
    ["Atlantic Plaza - Point Lisas", { listingType: "sale", ...COMMERCIAL }, true],
    ["Gulf City Mall, San Fernando - Commercial Space For Rent", { listingType: "rent", ...COMMERCIAL }, true],
    ["Valpark Shopping Plaza - Chaguanas", { listingType: "sale", ...COMMERCIAL }, true],
    ["Shoppes at Hope, Tobago - Retail Unit", { listingType: "sale", usage: "commercial" }, true],
    ["Eccles, Guyana - Distribution Center for Sale", { listingType: "sale", ...COMMERCIAL }, false],
    ["Villas at Piarco, Piarco - For Sale", { listingType: "sale", propertyKind: "residential_sale" }, false],
    ["Mandalay Gardens, Buena Vista Estate, Arima – For Sale", { listingType: "sale", propertyKind: "residential_sale" }, false],
    ["Atlantic Plaza Building For Sale", { listingType: "sale", ...COMMERCIAL }, false],
    ["ATLANTIC PLAZA – FOR SALE", { listingType: "sale", ...COMMERCIAL }, false],
    ["Atlantic Plaza - Point Lisas", { listingType: "sale", propertyKind: "residential_sale", usage: "residential" }, false],
    ["Atlantic Plaza - Point Lisas", { listingType: "sale" }, false],
    ["Mallard Heights, Arima - Commercial Unit", { listingType: "sale", ...COMMERCIAL }, false],
  ];
  for (const [title, over, want] of table) {
    assert.equal(isRentOnlySpace({ title, listingType: "sale", ...over }), want, title);
  }
});

test("isRentOnlySpace: usage commercial alone is commercial; the CRM's style does not decide it", () => {
  assert.equal(isRentOnlySpace({ title: "Gulf City Mall - Unit 4", listingType: "sale", usage: "commercial" }), true);
  assert.equal(isRentOnlySpace({ title: "Gulf City Mall - Unit 4", listingType: "sale", usage: "residential", style: "venue" }), false);
});

test("isRentOnlySpace: the listing type is not read (a plaza typed rent is still a rent-only space)", () => {
  assert.equal(isRentOnlySpace({ title: "Atlantic Plaza - Point Lisas", listingType: "rent", ...COMMERCIAL }), true);
  assert.equal(isRentOnlySpace({ title: "Atlantic Plaza - Point Lisas", listingType: null, ...COMMERCIAL }), true);
});

test("the inquiry path: a plaza typed sale is not a fit for a sale inquiry, but still fits a rent inquiry in the same place", () => {
  const plaza = LISTING({ id: "plaza", title: "Atlantic Plaza - Point Lisas", listingType: "sale", propertyKind: "commercial", price: 1_750_000 });
  const saleInquiry: Inquiry = { ref: "t-1", source: "property_inquiry", name: "Sam Fixture", phone: null, email: null, listingId: null, listingType: "sale", area: "Westmoorings", budget: { max: 2_000_000, currency: "TTD" }, beds: null, message: "" };
  assert.deepEqual(matchOurListings(saleInquiry, [plaza]), [], "a sale inquiry never gets the plaza");

  const rentPlaza = LISTING({ id: "plaza-rent", title: "Atlantic Plaza - Point Lisas", listingType: "rent", propertyKind: "commercial", price: 18_000 });
  const rentInquiry: Inquiry = { ...saleInquiry, listingType: "rent", budget: { max: 20_000, currency: "TTD" } };
  assert.deepEqual(matchOurListings(rentInquiry, [rentPlaza]).map((l) => l.id), ["plaza-rent"], "a rent inquiry still gets the plaza");

  const distribution = LISTING({ id: "dc", title: "Eccles, Guyana - Distribution Center for Sale", listingType: "sale", propertyKind: "commercial", price: 1_750_000 });
  assert.deepEqual(matchOurListings(saleInquiry, [distribution]).map((l) => l.id), ["dc"], "a commercial sale that is not a plaza or mall still fits a sale inquiry");
});
