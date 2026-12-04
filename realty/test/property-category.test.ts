import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findInterest } from "../extract.ts";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { categoryOfRequest, fitsOurListing, liveBuyerArgs, type LiveRequest } from "../flow/live-match.ts";
import { askTypeOf, listingTypeOfWord, marketTypeOf, propertyCategoryOf } from "../flow/property-category.ts";
import type { Listing } from "../flow/source.ts";
import { listingTypeFromCrm, listingTypeFromTitle } from "../flow/live-crm.ts";
import { propertyKindFromCrm } from "../flow/taxonomy.ts";
import type { CrmSeam } from "../flow/crm-seam.ts";
import { automatchClient, type AutomatchClientOpts } from "../node/automatch-client.ts";
import { automatchVendor } from "../node/automatch-vendor.ts";
import { demandOf as crmDemandOf, type CrmClientDemand } from "../crm.ts";
import { currencyOrDefault, normalizeCurrency, parseMoneyAmount } from "../flow/money-amount.ts";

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

test("marketTypeOf and the type sent to the market: typed text becomes the market's property_type", () => {
  assert.equal(marketTypeOf("Commercial unit or building"), "commercial");
  assert.equal(marketTypeOf("Land/Lot"), "land");
  assert.equal(marketTypeOf("Condominium"), "apartment");
  assert.equal(marketTypeOf("Townhouse"), "townhouse");
  assert.equal(marketTypeOf("House"), "house");
  assert.equal(marketTypeOf("House/Townhouse"), null, "two kinds: not narrowed");
  assert.equal(marketTypeOf("investment / development-ready"), null);
  assert.equal(marketTypeOf(null), null);
  const args = (t: string) => (liveBuyerArgs({ ...ASK(t), intent: "rent" }, "ref", "2026-12-04T12:00:00.000Z").buyer as Record<string, unknown>).property_type;
  assert.equal(args("Office Building"), "commercial");
  assert.equal(args("condo"), "apartment");
  assert.equal(args("Land/Lot"), "land");
  assert.equal(args("villa"), "villa", "a word the market list doesn't know goes as typed, as before");
});

test("listingTypeFromTitle: 'House for Rent' is a rent, 'for sale' a sale, both or neither is null", () => {
  assert.equal(listingTypeFromTitle("Rosalino Street, Woodbrook - House for Rent"), "rent");
  assert.equal(listingTypeFromTitle("Shop to let, Chaguanas"), "rent");
  assert.equal(listingTypeFromTitle("Warehouse for lease"), "rent");
  assert.equal(listingTypeFromTitle("3 bed house for sale"), "sale");
  assert.equal(listingTypeFromTitle("House for sale or for rent"), null);
  assert.equal(listingTypeFromTitle("FAIRWAY GREENS, TRINCITY - IN THE NEIGHBOURHOOD OF EAST GATES"), null);
  assert.equal(listingTypeFromTitle(null), null);
});

// The cases below mirror the CRM's scripts/exact-text-normalisers.test.ts (realtyf1on1inalsite PR #73, head 3aa1fb0).

test("propertyCategoryOf gives the right category for every property type text saved on a CRM client in prod (4 Dec 2026)", () => {
  const prod: Record<string, string> = {
    House: "residential", Apartment: "residential", apartment: "residential", Land: "land", "Office Building": "commercial",
    "Condominium in Tobago for Sale in Buccoo Homes": "residential", Condo: "residential", "House/Townhouse": "residential",
    Townhouse: "residential", Warehouse: "commercial", "Condominium in Tobago": "residential",
    "Commercial for Showroom (700sf) plus Office (300sf)": "commercial", "Commercial Sale": "commercial",
    "Commercial unit or building": "commercial", Commercial: "commercial",
  };
  for (const [text, category] of Object.entries(prod)) assert.equal(propertyCategoryOf(text), category, text);
});

test("propertyCategoryOf: the words the CRM added (plot, farm, venue, hall, factory, bonded, a bare building)", () => {
  for (const t of ["Plot", "Farm", "Farmland", "Agricultural", "Agriculture land"]) assert.equal(propertyCategoryOf(t), "land", t);
  for (const t of ["Event venue", "Hall", "Mall space", "Plaza unit", "Factory", "Restaurant", "Bonded warehouse", "Distribution centre", "Building"]) assert.equal(propertyCategoryOf(t), "commercial", t);
  for (const t of ["Apartment building", "Condominium building", "Townhouse", "Studio", "Villa", "Penthouse"]) assert.equal(propertyCategoryOf(t), "residential", t);
  assert.equal(propertyCategoryOf("Commercial land"), "land");
});

test("listingTypeOfWord reads the CRM's sale and rent words", () => {
  for (const t of ["sale", "for sale", "For-Sale", "FOR_SALE", "buy", "buying", "purchase", "sell"]) assert.equal(listingTypeOfWord(t), "sale", t);
  for (const t of ["rent", "for rent", "to rent", "to-rent", "rental", "rentals", "lease", "for lease", "to let", "let", "Leasing"]) assert.equal(listingTypeOfWord(t), "rent", t);
  for (const t of ["", "both", "sale or rent", "negotiable", "shortlet", null, undefined, 4]) assert.equal(listingTypeOfWord(t), null, String(t));
});

test("parseMoneyAmount and currency: the CRM's readers (a suffix is read, a magnitude is never guessed)", () => {
  const cases: Array<[unknown, number]> = [
    ["1500000", 1500000], ["1,500,000", 1500000], ["TT$1,500,000", 1500000], ["TTD 15000", 15000], ["15k", 15000], ["$15 k", 15000],
    ["1.5m", 1500000], ["1.5M", 1500000], ["US$2 million", 2000000], ["2 mil", 2000000], ["800k", 800000], ["12,500.50", 12500.5], [2500000, 2500000], [0, 0], ["4", 4],
  ];
  for (const [text, amount] of cases) assert.equal(parseMoneyAmount(text), amount, String(text));
  for (const t of ["15,000 - 25,000", "about two million", "1,5", "12,34,567", "-5", "", "abc", "15x", null, undefined, {}, -1, NaN]) assert.equal(parseMoneyAmount(t), null, String(t));
  assert.equal(normalizeCurrency("usd"), "USD");
  assert.equal(normalizeCurrency("US$"), "USD");
  assert.equal(normalizeCurrency("US Dollars"), "USD");
  assert.equal(normalizeCurrency("TT$"), "TTD");
  assert.equal(normalizeCurrency("euro"), null);
  assert.equal(currencyOrDefault(""), "TTD");
  assert.equal(currencyOrDefault(" usd "), "USD");
});

test("automatch-client: a brief with text budgets, US$ and no-figure bedrooms is read, as the CRM reads a saved client", async () => {
  const body = { ...BRIEF, budget_min: "TT$15k", budget_max: "25,000", currency: "US$", bedrooms_min: -1, bedrooms_max: -2 };
  const r = await automatchClient({ authorization: AUTH, body: JSON.stringify(body) }, ENV, clientOpts([OFFICE, FLAT]));
  assert.equal(r.status, 200);
  assert.equal((r.body.brief as { currency?: string } | undefined)?.currency ?? "USD", "USD");
  const zero = await automatchClient({ authorization: AUTH, body: JSON.stringify({ ...BRIEF, property_type: "Office Building", budget_max: 0, bedrooms_min: 0 }) }, ENV, clientOpts([OFFICE, FLAT]));
  assert.equal(zero.status, 200);
  assert.deepEqual(idsOf(zero), ["1"], "a budget_max of 0 is no ceiling, not 'nothing costs this little'");
  const bad = await automatchClient({ authorization: AUTH, body: JSON.stringify({ ...BRIEF, budget_min: "lots" }) }, ENV, clientOpts([OFFICE]));
  assert.equal(bad.status, 400);
  const inverted = await automatchClient({ authorization: AUTH, body: JSON.stringify({ ...BRIEF, budget_min: "2m", budget_max: "1.5m" }) }, ENV, clientOpts([OFFICE]));
  assert.equal(inverted.status, 400);
});

test("automatch-vendor: an offer priced '20k' with currency 'US$' is read; 'euro' is still refused", async () => {
  const ok = await vendor({ ...OFFER, property_type: "Commercial", price: "TT$20k", currency: "ttd" }, [CLIENT()]);
  assert.equal(ok.status, 200);
  assert.deepEqual(clientIds(ok), ["client-1"]);
  const usd = await vendor({ ...OFFER, property_type: "Commercial", currency: "US$" }, [CLIENT()]);
  assert.equal(usd.status, 200);
  assert.equal((await vendor({ ...OFFER, currency: "euro" }, [CLIENT()])).status, 400);
});

test("CRM client demand: a budget or bedroom figure of 0 or less is no figure (prod: budget_max 0, bedrooms_min 0, -1 and -2)", () => {
  const d = crmDemandOf({ id: "c1", budget_min: "0", budget_max: 0, bedrooms_min: -1, bedrooms_max: -2 });
  assert.deepEqual([d.budgetMin, d.budgetMax, d.bedroomsMin, d.bedroomsMax], [null, null, null, null]);
  const real = crmDemandOf({ id: "c2", budget_min: "15000", budget_max: 25000, bedrooms_min: "3", bedrooms_max: 4 });
  assert.deepEqual([real.budgetMin, real.budgetMax, real.bedroomsMin, real.bedroomsMax], [15000, 25000, 3, 4]);
});
