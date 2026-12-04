import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findInterest } from "../extract.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { categoryOfRequest, fitsOurListing, type LiveRequest } from "../flow/live-match.ts";
import { askTypeOf, listingTypeOfWord, propertyCategoryOf } from "../flow/property-category.ts";
import type { Listing } from "../flow/source.ts";
import { listingTypeFromCrm } from "../flow/live-crm.ts";
import { propertyKindFromCrm } from "../flow/taxonomy.ts";
import type { CrmSeam } from "../flow/crm-seam.ts";
import { automatchClient, type AutomatchClientOpts } from "../node/automatch-client.ts";
import { automatchVendor } from "../node/automatch-vendor.ts";
import type { CrmClientDemand } from "../crm.ts";

/**
 * Typed property types and sale/rent words read the way the CRM reads them (supabase/functions/_shared/propertyCategory.ts): land
 * first, then commercial, else residential. Before this, only the exact words "land" and "commercial" were commercial or land, so
 * "Commercial unit or building", "Office Building" and "Warehouse" were matched against houses. Invented data only.
 */

const TOKEN = "invented-automatch-token-0001";
const ENV = { BOPS_AUTOMATCH_TOKEN: TOKEN };
const AUTH = `Bearer ${TOKEN}`;
const NOW = new Date("2026-12-04T12:00:00.000Z");
const AREAS = new MemoryAreaResolver([{ name: "San Juan", region: "North East" }, { name: "Valsayn", region: "North East" }]);
const ROOT = mkdtempSync(join(tmpdir(), "property-category-store-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1",
  title: "Office space, San Juan",
  listingType: "rent",
  area: "San Juan",
  price: 20000,
  currency: "TTD",
  beds: 0,
  baths: 0,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/office-1",
  propertyKind: "commercial",
  ...over,
});
const OFFICE = LISTING();
const FLAT = LISTING({ id: "2", title: "2 bed apartment, San Juan", beds: 2, baths: 1, price: 18000, propertyKind: undefined });
const PLOT = LISTING({ id: "3", title: "Plot, San Juan", listingType: "sale", price: 900000, propertyKind: "land" });

const ASK = (propertyType: string | null, over: Partial<LiveRequest> = {}): LiveRequest => ({ intent: "rent", area: null, beds: null, propertyType, priceMin: 15000, priceMax: 25000, currency: "TTD", monthly: false, ...over });

test("propertyCategoryOf: land first, then commercial, else residential (the CRM's words)", () => {
  const land = ["Land", "land", "Land/Lot", "Lot", "Residential lot", "3 acres", "Acreage", "Parcel of land", "Commercial land"];
  const commercial = ["Commercial", "Commercial unit or building", "Office Building", "Office space", "Warehouse", "Warehousing", "Commercial Sale", "Showroom/office", "Retail shop", "Industrial", "Storage", "Commercial for Showroom (700sf) plus Office (300sf)"];
  const residential = ["House", "Apartment", "Condo", "Condominium in Tobago for Sale in Buccoo Homes", "House/Townhouse", "Townhouse", "", "Penthouse", "Workshop", "Shoppes at Hope"];
  for (const t of land) assert.equal(propertyCategoryOf(t), "land", t);
  for (const t of commercial) assert.equal(propertyCategoryOf(t), "commercial", t);
  for (const t of residential) assert.equal(propertyCategoryOf(t), "residential", t);
  assert.equal(propertyCategoryOf(null), "residential");
  assert.equal(propertyCategoryOf(undefined), "residential");
});

test("askTypeOf: one category across the types gives it; mixed kinds give null, as the CRM's automatchPropertyType", () => {
  assert.equal(askTypeOf([]), null);
  assert.equal(askTypeOf(["Office Building"]), "commercial");
  assert.equal(askTypeOf(["Warehouse", "Office Building"]), "commercial");
  assert.equal(askTypeOf(["Land/Lot"]), "land");
  assert.equal(askTypeOf(["House", "Apartment"]), "house");
  assert.equal(askTypeOf(["Apartment"]), "apartment");
  assert.equal(askTypeOf(["Apartment", "Office Building"]), null);
  assert.equal(askTypeOf(["  ", ""]), null);
});

test("categoryOfRequest reads typed types by their words, not only the exact words land and commercial", () => {
  assert.equal(categoryOfRequest("Commercial unit or building"), "commercial");
  assert.equal(categoryOfRequest("office building"), "commercial");
  assert.equal(categoryOfRequest("Warehouse"), "commercial");
  assert.equal(categoryOfRequest("showroom/office"), "commercial");
  assert.equal(categoryOfRequest("Land/Lot"), "land");
  assert.equal(categoryOfRequest("commercial"), "commercial");
  assert.equal(categoryOfRequest("land"), "land");
  assert.equal(categoryOfRequest("apartment"), "residential");
  assert.equal(categoryOfRequest("  "), null);
  assert.equal(categoryOfRequest(null, 2), "residential", "a typeless bedded ask is still residential");
  assert.equal(categoryOfRequest(null, null), null);
});

test("fitsOurListing: a 'Commercial unit or building' ask fits the office and not the flat; before, it was the other way round", () => {
  assert.equal(fitsOurListing(ASK("Commercial unit or building"), OFFICE), true);
  assert.equal(fitsOurListing(ASK("Commercial unit or building"), FLAT), false);
  assert.equal(fitsOurListing(ASK("Office Building"), OFFICE), true);
  assert.equal(fitsOurListing(ASK("Warehouse"), OFFICE), true);
  assert.equal(fitsOurListing(ASK("Land/Lot", { intent: "buy", priceMin: 800000, priceMax: 1_000_000 }), PLOT), true);
  assert.equal(fitsOurListing(ASK("Land/Lot", { intent: "buy", priceMin: 800000, priceMax: 1_000_000 }), LISTING({ id: "4", listingType: "sale", propertyKind: undefined, title: "House, San Juan", price: 900000, beds: 3 })), false);
  assert.equal(fitsOurListing(ASK("apartment", { beds: 2 }), FLAT), true);
  assert.equal(fitsOurListing(ASK("apartment", { beds: 2 }), OFFICE), false);
});

test("propertyKindFromCrm reads the typed type's words: showroom, storage and parcel too", () => {
  assert.equal(propertyKindFromCrm("for-rent", "Showroom"), "commercial");
  assert.equal(propertyKindFromCrm("for-rent", "Storage"), "commercial");
  assert.equal(propertyKindFromCrm("for-sale", "Parcel"), "land");
  assert.equal(propertyKindFromCrm("for-sale", "Commercial"), "commercial");
  assert.equal(propertyKindFromCrm("for-rent", "Apartment"), "rental");
  assert.equal(propertyKindFromCrm("for-sale", "House"), "residential_sale");
});

test("listingTypeOfWord: for-sale, For Sale, for_rent, To Let, Buy, Lease; anything else is null", () => {
  for (const t of ["sale", "For Sale", "for-sale", "for_sale", "forsale", " BUY ", "purchase"]) assert.equal(listingTypeOfWord(t), "sale", t);
  for (const t of ["rent", "For Rent", "for-rent", "for_rent", "To Let", "to rent", "rental", "lease", "For Lease"]) assert.equal(listingTypeOfWord(t), "rent", t);
  for (const t of ["", "  ", "lend", "shortlet", "sale or rent", null, undefined, 3]) assert.equal(listingTypeOfWord(t), null, String(t));
  assert.equal(listingTypeFromCrm("for-rent"), "rent");
  assert.equal(listingTypeFromCrm("For Sale"), "sale");
  assert.equal(listingTypeFromCrm(null), null);
});

test("findInterest: a unit beside a commercial word is commercial, not an apartment", () => {
  assert.deepEqual(findInterest("Commercial unit or building in Port of Spain").types, ["commercial"]);
  assert.deepEqual(findInterest("office units in Port of Spain for rent").types, ["commercial"]);
  assert.deepEqual(findInterest("3 bedroom unit in Westmoorings").types, ["apartment"]);
  assert.deepEqual(findInterest("2 bed apartment, office nearby").types, ["apartment", "commercial"], "an apartment named as such stays one");
});

/* ---------------- the CRM's two callers ---------------- */

const seamOf = (listings: Listing[]): CrmSeam => ({ connected: true, listings: async () => ({ status: "ok", listings }), agents: async () => [] });
const clientOpts = (listings: Listing[]): AutomatchClientOpts => ({ seam: seamOf(listings), areas: AREAS, knowledge: null, now: NOW, root: ROOT });
const BRIEF = { listing_type: "rent", location: "San Juan", budget_min: 15000, budget_max: 25000 };
const idsOf = (r: { body: Record<string, unknown> }) => (r.body.matches as { property_id: string }[]).map((m) => m.property_id);

test("automatch-client: the raw typed type 'Commercial unit or building' (no CRM normalising) matches the office, not the flat", async () => {
  const r = await automatchClient({ authorization: AUTH, body: JSON.stringify({ ...BRIEF, property_type: "Commercial unit or building" }) }, ENV, clientOpts([OFFICE, FLAT]));
  assert.equal(r.status, 200);
  assert.deepEqual(idsOf(r), ["1"]);
  const wh = await automatchClient({ authorization: AUTH, body: JSON.stringify({ ...BRIEF, property_type: "Warehouse" }) }, ENV, clientOpts([OFFICE, FLAT]));
  assert.deepEqual(idsOf(wh), ["1"]);
});

const CLIENT = (over: Partial<CrmClientDemand> = {}): CrmClientDemand => ({
  id: "client-1",
  agentId: 3,
  name: "Invented Tenant Ann",
  status: "active",
  isPurchaser: true,
  isVendor: false,
  listingType: "for-rent",
  budgetMin: 15000,
  budgetMax: 25000,
  budgetCurrency: "TTD",
  bedroomsMin: null,
  bedroomsMax: null,
  bathroomsMin: null,
  preferredLocations: [{ type: "city", value: "San Juan", city: "San Juan", region: "North East", displayPath: "San Juan, North East" }],
  propertyTypes: ["Commercial unit or building"],
  updatedAt: "2026-12-01T12:00:00.000Z",
  ...over,
});
const OFFER = { listing_type: "rent", location: "San Juan", price: 20000, bedrooms: 0, bathrooms: 0 };
const vendor = (body: unknown, clients: CrmClientDemand[]) =>
  automatchVendor({ authorization: AUTH, body: JSON.stringify(body) }, ENV, { clients, demand: [], areas: AREAS, knowledge: null, now: NOW, root: ROOT });
const clientIds = (r: { body: Record<string, unknown> }) => (r.body.client_matches as { client_id: string }[]).map((m) => m.client_id);

test("automatch-vendor: clients who typed Office Building, Warehouse or 'Commercial unit or building' are matched to a commercial offer, and not to a flat", async () => {
  const clients = [
    CLIENT({ id: "unit" }),
    CLIENT({ id: "office", propertyTypes: ["Office Building"] }),
    CLIENT({ id: "warehouse", propertyTypes: ["Warehouse"] }),
    CLIENT({ id: "flat", propertyTypes: ["Apartment"], bedroomsMin: 2 }),
    CLIENT({ id: "mixed", propertyTypes: ["Apartment", "Office Building"] }),
  ];
  const office = await vendor({ ...OFFER, property_type: "Commercial" }, clients);
  assert.equal(office.status, 200);
  // A client who typed an apartment and an office building is not narrowed to either kind (askTypeOf is null), so is a candidate for both.
  assert.deepEqual(clientIds(office).sort(), ["mixed", "office", "unit", "warehouse"]);
  const flat = await vendor({ ...OFFER, property_type: "Apartment", bedrooms: 2, price: 18000 }, clients);
  assert.deepEqual(clientIds(flat).sort(), ["flat", "mixed"]);
});

test("automatch-vendor: the result still shows the client's first typed type, and a client typed 'for sale' or 'To Let' is read", async () => {
  const r = await vendor({ ...OFFER, property_type: "Commercial" }, [CLIENT({ id: "unit", listingType: "To Let" })]);
  assert.deepEqual(clientIds(r), ["unit"]);
  assert.equal((r.body.client_matches as { property_type: string }[])[0].property_type, "commercial unit or building");
  const sale = await vendor({ ...OFFER, listing_type: "For Sale", price: 900000, property_type: "Land" }, [CLIENT({ id: "plot", listingType: "for sale", budgetMin: 800000, budgetMax: 1_000_000, propertyTypes: ["Land/Lot"] })]);
  assert.deepEqual(clientIds(sale), ["plot"]);
});
