import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryAreaResolver, type AreaResolver } from "../flow/areas.ts";
import { AREA_LOOKUPS_AT_ONCE, askOf, automatchPairs, bandOf, FAIR, isOwnListingAdvert, kindMismatchPenalty, LOT_BAND, lotFit, looksLikeAdvert, scorePair, totalScore, widenSuggestions, type AutomatchAsk } from "../flow/automatch.ts";
import { findInterest } from "../extract.ts";
import { CRM_NOT_CONNECTED_TEXT, CRM_UNREACHABLE_TEXT, liveCrmSeam, NOT_CONNECTED, type CrmSeam, type SeamAgent } from "../flow/crm-seam.ts";
import { categoryOfListing, fitsOurListing, matchOurListings, type LiveRequest } from "../flow/live-match.ts";
import { typeOfTitle } from "../flow/listing-title.ts";
import type { Listing } from "../flow/source.ts";
import { loadAutomatch, staffAutomatch } from "../node/automatch.ts";
import { SEARCH_DB } from "../node/search-store.ts";

/**
 * 1on1 CRM Automatch: the score's parts, the bands, the pairing rules (which are live matching's), the owner gate, and the
 * honest CRM notices. Invented data only: made-up people, 555-style phone numbers, invented listings.
 */

const NOW = new Date("2026-11-14T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-1",
  area: "Westmoorings",
  beds: 2,
  budget: 9000,
  currency: "TTD",
  type: "apartment",
  listingType: "rent",
  lastSeenAt: ago(0),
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

/** Score one ask against one listing with everything else at its best, unless a part is overridden. */
const scoreOf = (ask: Partial<AutomatchAsk>, l: Partial<Listing>, areaRelation: "same" | "nearby" | null = "same", days = 0) =>
  scorePair(ASK({ lastSeenAt: ago(days), ...ask }), LISTING(l), { areaRelation, now: NOW });

const PLACES = [
  { name: "Westmoorings", region: "North West" as const, neighbours: ["Glencoe", "Diego Martin"] },
  { name: "Glencoe", region: "North West" as const, neighbours: ["Westmoorings"] },
  { name: "Diego Martin", region: "North West" as const, neighbours: ["Westmoorings"] },
  { name: "Chaguanas", region: "Central" as const },
];
const AREAS = new MemoryAreaResolver(PLACES);

test("price: full at or under the budget, linear to 0 at 30% over, and 0 when a price is missing (stated in the reason)", () => {
  assert.equal(scoreOf({ budget: 9000 }, { price: 9000 }).parts.price, 25, "exact");
  assert.equal(scoreOf({ budget: 9000 }, { price: 8000 }).parts.price, 25, "under budget");
  assert.equal(scoreOf({ budget: 9000 }, { price: 6390 }).parts.price, 25, "a single budget: 29% under still gets the full 25");
  assert.ok(Math.abs(scoreOf({ budget: 9000 }, { price: 10_350 }).parts.price - 12.5) < 1e-9, "15% over is half");
  const twentyPercentOver = scoreOf({ budget: 9000 }, { price: 10_800 }).parts.price;
  assert.ok(Math.abs(twentyPercentOver - 25 * (1 - 0.2 / 0.3)) < 1e-9, "20% over keeps a third of the points");
  const twentyNinePercentOver = scoreOf({ budget: 9000 }, { price: 11_610 }).parts.price;
  assert.ok(twentyNinePercentOver > 0 && twentyNinePercentOver < 1, "29% over is a small positive, not zero");
  assert.equal(scoreOf({ budget: 9000 }, { price: 11_700 }).parts.price, 0, "30% over is zero");
  assert.equal(scoreOf({ budget: 9000 }, { price: 12_000 }).parts.price, 0, "past 30% stays zero");
  const noPrice = scoreOf({ budget: 9000 }, { price: 0 });
  assert.equal(noPrice.parts.price, 0);
  assert.match(noPrice.reason, /no price listed/);
  const noBudget = scoreOf({ budget: null }, { price: 9000 });
  assert.equal(noBudget.parts.price, 0);
  assert.match(noBudget.reason, /no budget given/);
});

test("area: same area 30, nearby 15, not checked 0", () => {
  assert.equal(scoreOf({}, {}, "same").parts.area, 30);
  assert.equal(scoreOf({}, { area: "Glencoe" }, "nearby").parts.area, 15);
  assert.equal(scoreOf({}, {}, null).parts.area, 0);
});

test("beds: exact 20, one more than asked 10, fewer than asked or two more 0, unknown 0", () => {
  assert.equal(scoreOf({ beds: 2 }, { beds: 2 }).parts.beds, 20);
  assert.equal(scoreOf({ beds: 2 }, { beds: 3 }).parts.beds, 10);
  assert.equal(scoreOf({ beds: 2 }, { beds: 1 }).parts.beds, 0, "one fewer than asked is out");
  assert.equal(scoreOf({ beds: 2 }, { beds: 4 }).parts.beds, 0);
  assert.equal(scoreOf({ beds: 2 }, { beds: 0 }).parts.beds, 0, "the listing gives no beds");
  assert.equal(scoreOf({ beds: null }, { beds: 2 }).parts.beds, 0, "the ask gives no beds");
});

test("a bedroom range (2 to 3): either end and anything between is full; one more than the top is 10; fewer than the bottom is 0", () => {
  const range = { beds: 2, bedsMax: 3 };
  assert.equal(scoreOf(range, { beds: 2 }).parts.beds, 20);
  assert.equal(scoreOf(range, { beds: 3 }).parts.beds, 20);
  assert.equal(scoreOf(range, { beds: 4 }).parts.beds, 10);
  assert.equal(scoreOf(range, { beds: 1 }).parts.beds, 0);
  assert.equal(scoreOf(range, { beds: 5 }).parts.beds, 0);
  const inside = scoreOf(range, { beds: 2 }).reason;
  assert.match(inside, /2 beds \(asked 2–3 beds\)/);
  assert.doesNotMatch(inside, /fewer|one from|one more/, "a 2 inside 2 to 3 is not one fewer");
  assert.match(scoreOf(range, { beds: 4 }).reason, /4 beds, one more than the 2–3 asked/);
});

test("the beds rule in pairs: a strict 3-bed ask is not paired with a 2-bed at its price; 3 and one more (4) are, a range takes 2 to 3", async () => {
  const at = (beds: number) => LISTING({ id: `b${beds}`, title: `${beds} bed apartment, Westmoorings`, listingType: "rent", price: 11000, beds });
  const listings = [at(1), at(2), at(3), at(4), at(5)];
  const strict = await automatchPairs([ASK({ listingType: "rent", type: "apartment", budget: 11000, beds: 3 })], listings, AREAS, NOW);
  assert.deepEqual(strict.map((p) => p.listing.id).sort(), ["b3", "b4"]);
  assert.equal(strict.find((p) => p.listing.id === "b4")?.parts.beds, 10, "one more than asked is half the beds points");
  const range = await automatchPairs([ASK({ listingType: "rent", type: "apartment", budget: 11000, beds: 2, bedsMax: 3 })], listings, AREAS, NOW);
  assert.deepEqual(range.map((p) => p.listing.id).sort(), ["b2", "b3", "b4"]);
  assert.equal(range.find((p) => p.listing.id === "b2")?.parts.beds, 20);
  assert.equal(range.find((p) => p.listing.id === "b3")?.parts.beds, 20);
});

test("type and sale or rent: 5 each; no type asked gives the kind-of-place 5; a different kind gives 0", () => {
  assert.equal(scoreOf({ listingType: "rent" }, { listingType: "rent" }).parts.saleRent, 5);
  assert.equal(scoreOf({ listingType: "rent" }, { listingType: "sale" }).parts.saleRent, 0);
  assert.equal(scoreOf({ type: null }, {}).parts.kind, 5, "no type asked");
  assert.equal(scoreOf({ type: "apartment" }, {}).parts.kind, 5, "residential as residential");
  assert.equal(scoreOf({ type: "land" }, {}).parts.kind, 0, "land asked, residential listing");
});

test("recency: full 15 up to 30 days, then step down by tier, 0 after 365 days", () => {
  const recencyAt = (days: number) => scoreOf({}, {}, "same", days).parts.recency;
  assert.equal(recencyAt(0), 15);
  assert.equal(recencyAt(5), 15, "5 days");
  assert.equal(recencyAt(29), 15, "29 days");
  assert.equal(recencyAt(30), 15, "30 days is still full");
  assert.equal(recencyAt(31), 12, "31 days drops to 12");
  assert.match(scoreOf({}, {}, "same", 2).reason, /posted 2 days ago$/);
  assert.match(scoreOf({}, {}, "same", 0).reason, /posted today$/);
});

test("recency: the tier boundaries are 60, 90, 120, 365 and 366 days", () => {
  const recencyAt = (days: number) => scoreOf({}, {}, "same", days).parts.recency;
  assert.equal(recencyAt(31), 12);
  assert.equal(recencyAt(60), 12);
  assert.equal(recencyAt(61), 9);
  assert.equal(recencyAt(90), 9);
  assert.equal(recencyAt(91), 6);
  assert.equal(recencyAt(120), 6);
  assert.equal(recencyAt(121), 3);
  assert.equal(recencyAt(365), 3);
  assert.equal(recencyAt(366), 0);
});

test("recency: a newer ask outranks an otherwise identical older one (only the age differs)", async () => {
  const day29 = scoreOf({}, {}, "same", 29);
  const day31 = scoreOf({}, {}, "same", 31);
  const day61 = scoreOf({}, {}, "same", 61);
  assert.ok(day29.score > day31.score && day31.score > day61.score);
  assert.deepEqual({ ...day29.parts, recency: 0 }, { ...day31.parts, recency: 0 }, "everything but recency is the same");

  const pairs = await automatchPairs([ASK({ id: "old", lastSeenAt: ago(61) }), ASK({ id: "new", lastSeenAt: ago(0) })], [LISTING()], AREAS, NOW);
  assert.deepEqual(pairs.map((p) => p.ask.id), ["new", "old"]);
});

test("recency is measured from the posted date (firstSentAt) when the ask has one, else from last seen", () => {
  const posted = scorePair({ ...ASK({ lastSeenAt: ago(0) }), postedAt: ago(7) }, LISTING(), { areaRelation: "same", now: NOW });
  assert.equal(posted.parts.recency, 15, "posted a week ago is still full, seen today");
  assert.match(posted.reason, /posted 7 days ago$/);
  const unparsed = scorePair({ ...ASK({ lastSeenAt: ago(0) }), postedAt: "not a date" }, LISTING(), { areaRelation: "same", now: NOW });
  assert.equal(unparsed.parts.recency, 15, "an unreadable posted date falls back to last seen");
  const oldPost = scorePair({ ...ASK({ lastSeenAt: ago(0) }), postedAt: ago(40) }, LISTING(), { areaRelation: "same", now: NOW });
  assert.equal(oldPost.parts.recency, 12, "a posted date 40 days ago is tier 12, though seen today");
  const fallback = scorePair({ ...ASK({ lastSeenAt: ago(40) }), postedAt: "not a date" }, LISTING(), { areaRelation: "same", now: NOW });
  assert.equal(fallback.parts.recency, 12, "an unreadable posted date uses last seen (40 days, tier 12)");
});

test("the score is an integer from 0 to 100, the parts add up to it, and a perfect pair is 100", () => {
  const perfect = scoreOf({}, {});
  assert.equal(perfect.score, 100);
  assert.equal(perfect.parts.price + perfect.parts.area + perfect.parts.beds + perfect.parts.saleRent + perfect.parts.kind + perfect.parts.recency, 100);
  // Ten percent over with everything else at its best: 25 * (1 - 0.1 / 0.3) + 30 + 20 + 5 + 5 + 15 = 91.67, rounded to 92.
  assert.equal(scoreOf({}, { price: 9900 }).score, 92);
  for (const price of [0, 5000, 9000, 9900, 10_800, 30_000])
    for (const beds of [0, 1, 2, 3, 6])
      for (const areaRelation of ["same", "nearby", null] as const)
        for (const days of [0, 2.5, 10, 29, 400]) {
          const s = scoreOf({ type: "land" }, { price, beds, listingType: "sale" }, areaRelation, days).score;
          assert.ok(Number.isInteger(s) && s >= 0 && s <= 100, `score ${s} for ${price}/${beds}/${areaRelation}/${days}`);
        }
  assert.equal(scoreOf({ type: "land", beds: 2, listingType: "rent" }, { price: 30_000, beds: 9, listingType: "sale" }, null, 400).score, 0);
});

test("the reason is one plain line in the desk's words", () => {
  const s = scorePair(ASK({ budget: 1_800_000, beds: 2, type: "house", listingType: "sale", lastSeenAt: ago(2) }), LISTING({ price: 1_750_000, beds: 2, listingType: "sale", title: "Test house" }), { areaRelation: "same", now: NOW });
  assert.equal(s.reason, "Same area (Westmoorings), 2 beds as asked, TT$1.75m within TT$1.8m budget, posted 2 days ago");
  assert.doesNotMatch(s.reason, /\n/);
});

test("bands: 75 and above strong, 50 to 74 fair, below 50 none", () => {
  assert.equal(bandOf(100), "strong");
  assert.equal(bandOf(75), "strong");
  assert.equal(bandOf(74), "fair");
  assert.equal(bandOf(50), "fair");
  assert.equal(bandOf(49), null);
});

test("pairs are eligible only by live matching's rules: a rent ask never pairs with a sale listing, and results come back best first", async () => {
  const rentAsk = ASK({ id: "rent-ask" });
  const saleAsk = ASK({ id: "sale-ask", listingType: "sale", budget: 1_800_000, beds: 3, type: "house", lastSeenAt: ago(40) });
  const listings = [
    LISTING({ id: "same", title: "Same flat", price: 8500 }),
    LISTING({ id: "near", title: "Glencoe flat", area: "Glencoe", price: 9000 }),
    LISTING({ id: "rent-dear", title: "Too dear flat", price: 12_000 }),
    LISTING({ id: "sold", title: "Sold flat", status: "sold" }),
    LISTING({ id: "for-sale", title: "House for sale", listingType: "sale", price: 1_750_000, beds: 3 }),
  ];
  const pairs = await automatchPairs([rentAsk, saleAsk], listings, AREAS, NOW);
  const forRent = pairs.filter((p) => p.ask.id === "rent-ask").map((p) => p.listing.id);
  assert.deepEqual(forRent, ["same", "near"], "same area first, and the nearby one below it");
  assert.equal(pairs.find((p) => p.listing.id === "near")?.areaRelation, "nearby");
  assert.ok(pairs.every((p) => p.ask.listingType === p.listing.listingType), "sale vs rent is never crossed");
  assert.deepEqual(pairs.filter((p) => p.ask.id === "sale-ask").map((p) => p.listing.id), ["for-sale"]);
  assert.ok(pairs.every((p, i) => i === 0 || pairs[i - 1].score >= p.score), "best first");
  assert.ok(pairs.every((p) => Number.isInteger(p.score) && p.score >= 0 && p.score <= 100));
});

test("a plaza or mall space typed sale is never paired with a sale ask, though the category and price would fit; it still pairs with a rent ask", async () => {
  const saleAsk = ASK({ id: "commercial-sale", listingType: "sale", type: "commercial", budget: 2_000_000, beds: 2 });
  const rentAsk = ASK({ id: "commercial-rent", listingType: "rent", type: "commercial", budget: 20_000, beds: 2 });
  const listings = [
    LISTING({ id: "plaza-sale", title: "Atlantic Plaza - Point Lisas", listingType: "sale", propertyKind: "commercial", price: 1_900_000, beds: 2 }),
    LISTING({ id: "plaza-rent", title: "Atlantic Plaza - Point Lisas", listingType: "rent", propertyKind: "commercial", price: 18_000, beds: 2 }),
    LISTING({ id: "dc-sale", title: "Eccles, Guyana - Distribution Center for Sale", listingType: "sale", propertyKind: "commercial", price: 1_900_000, beds: 2 }),
    LISTING({ id: "mall-building", title: "Atlantic Plaza Building For Sale", listingType: "sale", propertyKind: "commercial", price: 1_900_000, beds: 2 }),
  ];
  const pairs = await automatchPairs([saleAsk, rentAsk], listings, AREAS, NOW);
  assert.deepEqual(pairs.filter((p) => p.ask.id === "commercial-sale").map((p) => p.listing.id).sort(), ["dc-sale", "mall-building"], "the plaza typed sale is out of the sale ask; the others are not plazas or malls");
  assert.deepEqual(pairs.filter((p) => p.ask.id === "commercial-rent").map((p) => p.listing.id), ["plaza-rent"], "the same place, typed rent, still pairs with the rent ask");
});

test("the pairs are exactly the listings matchOurListings gives the same ask (the rules are reused, not copied)", async () => {
  const listings = [
    LISTING({ id: "a", title: "Flat A", price: 8500 }),
    LISTING({ id: "b", title: "Flat B", area: "Glencoe", price: 10_000, beds: 3 }),
    LISTING({ id: "c", title: "Flat C", area: "Chaguanas", price: 9000 }),
    LISTING({ id: "d", title: "Flat D", price: 6000, beds: 4 }),
    LISTING({ id: "e", title: "Flat E", listingType: "sale", price: 9000 }),
  ];
  const ask = ASK({ id: "x" });
  const request: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: null, priceMax: 9000, currency: "TTD", monthly: true };
  const fromMatch = (await matchOurListings(request, listings, AREAS)).map((m) => m.title).sort();
  const fromAutomatch = (await automatchPairs([ask], listings, AREAS, NOW)).map((p) => p.listing.title).sort();
  assert.deepEqual(fromAutomatch, fromMatch);
  assert.ok(fromMatch.length >= 2, "the fixture has matches to compare");
});

/* The real anonymised posts: adverts (for sale, reduced, luxury, ono…) and requests (looking for, wanted, sale search…). */
const ADVERTS = [
  "✨ MARAVILLAS | LUXURY RESIDENCES, MARAVAL\n\nExperience elevated contemporary living in one of Trinidad’s most sought-after addresses. 3 bedroom townhouses from TT$2.3M",
  "Camelot Unit 23 Limited\nCamelot Townhouses, North Valsayn\nPrice: $2.95M\n\nLocated within a secure, gated compound",
  "*House, Santa Monica Trace West, St. Helena - For Sale | $3.5M*\n\nSet within the growing residential community",
  "🌿 EXCLUSIVE DEVELOPMENT OPPORTUNITY | GOODWOOD PARK, TRINIDAD\n\n40,000 SQ. FT. FREEHOLD | TT$4.2M\n\nA rare opportunity",
  "REDUCED✨ Nelson Street, St. Joseph – $7,000 (Negotiable) ✨\n\nStep into refined living with this elegant and thoughtfully designed home",
  "🔻 *REDUCED: FOR SALE* ⤵️\n📍 Diego Martin, Diamond Vale\n🛏 4 Bedroom  🚿 3.5 Bathroom\n🏠 Unfurnished House",
  "Older home for sale in Petit Valley. Needs upgrades.  $2.3M Ono.",
  // A long advert that says "seeking" well past the start (its pitch to buyers), not up front as a request does.
  "Camelot Unit 23 Limited\nCamelot Townhouses, North Valsayn\nPrice: $2.95M\n\nLocated within a secure, gated compound in the desirable North Valsayn area, this well-appointed townhouse offers comfort, functionality, and thoughtful upgrades throughout.\n\nProperty Highlights:\n* 3 spacious bedrooms\n\nA great opportunity for homeowners or investors seeking a centrally located property.",
  // Adverts that read as asks today: the headline is the advert, and the body's "seeking", "looking for" and "requires" are its pitch.
  "🏢 CORPORATE HOUSING OPPORTUNITY | OCEAN PARK, CARENAGE 🌊\n\nPREMIUM ACCOMMODATION FOR CORPORATE CLIENTS, EXPATRIATES & EXECUTIVE TEAMS\n\nAn exceptional opportunity for companies seeking quality, fully furnished accommodation for expatriate personnel, senior executives and corporate teams.\n\nThis offering comprises THREE FULLY SELF-CONTAINED APARTMENTS",
  "SOFT COMMERCIAL / PROFESSIONAL / OFFICE SPACE FOR RENT\n\n📍 Early, Saddle Road, Maraval\n\nLooking for a well-located space for your business or professional practice? This 640 sq. ft. space is an excellent opportunity for businesses seeking a convenient and professional setting in Maraval.\n\n✨ Property Highlights:\n📐 640 sq. ft.\n📍 Early, Saddle Road, Maraval\n💰 $7,500 per month",
  "*BAYSIDE TOWERS – Commercial rental.*\nSecure ground floor location of Bayside Towers! \n923 sq. ft. of floor space. \nOpportunity for entrepreneurs. looking to establish their business.\n*$9,000 per month.*",
  "*Dow Village, Couva | Income-Generating Fixer-Upper For Sale: TTD$5.9M*\nMulti-unit property on ~9,100 sq. ft. with main house, townhouses, and apartments—strong income potential and excellent main road visibility.\nRequires renovation but offers significant upside for investors seeking a value-add opportunity.",
  "✨ YOUR HOME AWAY FROM HOME – FLEXIBLE RENTAL ACCOMMODATION\n\n📍 Woodford Street, Port of Spain\n\nLife may be in transition, but your comfort doesn't have to be.\n\nAre you renovating your home, searching for your dream property or simply in need of somewhere comfortable to stay during a transitional period?",
  "Santa Cruz 2 bedroom 2 bathroom Apartments for Rent\n\nLooking for a beautiful, comfortable and modern place to call home? We have 2 brand-new apartments available for rent!\n\n✨ Apartment Features:\nSpacious private patio",
  // A rhetorical question in the body of an advert: the headline has no advert wording, the body's "for sale" does.
  "Spacious 3 bed townhouse in Maraval\nLooking for a new home? It is for sale at TT$3M.",
];
const REQUESTS = [
  "Good Morning \nAny 2 bedroom Bayside Towers for sale.?",
  "Anyone has this building on the Diego Martin main road for sale?",
  "Looking usual west areas budget $1.6M min 2 beds",
  "Rental Search!!\n\nLooking for a 2 or 3 bedroom, FF, apartment in the West. Budget TT$10,000",
  "*SALE SEARCH*\nStand alone house only\nFlat/Bungalow style \n3-4 bedrooms \nPool",
  "Good morning. I need a house in Glencoe that’s unfurnished. 3 to 4 bedrooms.",
  "🏡 *PROPERTY WANTED – 2-BEDROOM TOWNHOUSE FOR RENT*\n\n📍 Preferred Locations:\nDiego Martin",
  "Sale Search:\n* East West Central\n* 2 or 3 bedroom House\n* 1.5M Max",
  "Hi All\nAny La Fontaine units for rent up to $20,000.",
  "Any *commercial* land for sale in and around Aranguez and El Socorro?\n *Minimum* 15,000 sft\nBudget (market price)",
  "🏡 *URGENT RENTAL REQUIREMENT – WEST TRINIDAD*\n\nPROPERTY REQUIREMENTS:\n\n📍 *Location: West Trinidad ONLY*\n\n🛏️ 3 Bedrooms\n\n🛋️ Semi-furnished",
  "🏡 SALE SEARCH | VICTORIA KEYES\n\nLooking to purchase a 2- or 3-bedroom apartment.\n\n💰 Budget -TT$1.9 million\n\n📩 Kindly send any available options with photos and the asking price.",
  "Good Morning \nAny 2 bedroom Bayside Towers for sale.?",
  "Anyone has this building on the Diego Martin main road for sale?",
  "Looking for office space for rent in Maraval, 600-800 sq ft, budget 8k",
  "Client looking for a 3 bed house for rent in Westmoorings, pool preferred",
  "RENTAL SEARCH: 2 bed apartment, Woodbrook, TT$8k",
];

test("an advert is detected: each real advert reads as an advert", () => {
  for (const text of ADVERTS) assert.equal(looksLikeAdvert(text), true, text);
});

test("a request is not an advert: each real ask reads as a request, even when it says for sale or for rent", () => {
  for (const text of REQUESTS) assert.equal(looksLikeAdvert(text), false, text);
  assert.equal(looksLikeAdvert(""), false);
  assert.equal(looksLikeAdvert(null), false);
});

test("askOf: an advert demand row is not an ask; a request row with the same place is", () => {
  const row = { id: "adv", area: "Petit Valley", development: null, beds: null, price: 2_300_000, currency: "TTD", type: "house", listingType: "sale", lastSentAt: ago(1) };
  assert.equal(askOf({ ...row, originalText: ADVERTS[6] }), null);
  assert.ok(askOf({ ...row, originalText: REQUESTS[5] }));
});

test("a rhetorical question is not asking wording: an advert's 'Looking for a new home?' is pitch, a request's own question is not", () => {
  assert.equal(looksLikeAdvert("Hi all\nLooking for a 2 bed for sale in Maraval? Budget TT$2M."), false, "the message's first question is the request");
  assert.equal(looksLikeAdvert("Looking for a 2 bed for sale in Maraval? Budget TT$2M, ready to view."), false, "the first sentence is never read as rhetorical");
});

// The listing the advert "Early, Saddle Road, Maraval" is for, as the CRM has it (price and floor as the advert states them).
const EARLY_LISTING = (over: Partial<Listing> = {}): Listing => LISTING({ id: "early", title: "Early Maraval - Office/ Studio Space For Rent", listingType: "rent", area: "Maraval", price: 7500, currency: "TTD", squareFeet: 640, ...over });
const EARLY_ADVERT = "SOFT COMMERCIAL / PROFESSIONAL / OFFICE SPACE FOR RENT\n\n📍 Early, Saddle Road, Maraval\n\nLooking for a well-located space for your business or professional practice? This 640 sq. ft. space is an excellent opportunity for businesses seeking a convenient and professional setting in Maraval.\n\n✨ Property Highlights:\n📐 640 sq. ft.\n📍 Early, Saddle Road, Maraval\n💰 $7,500 per month";

test("isOwnListingAdvert: the advert for a listing, stored as an ask, is that listing's own advert; a genuine request is not", () => {
  const own = ASK({ id: "own", text: EARLY_ADVERT, area: "Maraval", beds: null, budget: 7500, currency: "TTD", listingType: "rent", type: "office" });
  assert.equal(isOwnListingAdvert(own, EARLY_LISTING()), true, "same budget, and the text names Early and Maraval");
  assert.equal(isOwnListingAdvert({ ...own, floor: { min: 640, max: null } }, EARLY_LISTING({ title: "Maraval office", address: null })), true, "same budget and the stated floor is the listing's 640 sq ft");
  assert.equal(isOwnListingAdvert({ ...own, text: "Woodbrook office for rent, 7500" }, EARLY_LISTING()), false, "the same budget but neither the floor nor the place is named");

  const request = ASK({ id: "req", text: "Looking for office space for rent in Maraval, 600-800 sq ft, budget 7500 TTD", area: "Maraval", beds: null, budget: 7500, currency: "TTD", listingType: "rent", type: "office", floor: { min: 600, max: 800 } });
  assert.equal(isOwnListingAdvert(request, EARLY_LISTING()), false, "a genuine request with the same budget is not the listing's own advert");

  assert.equal(isOwnListingAdvert({ ...own, budget: 8000 }, EARLY_LISTING()), false, "another budget is another listing");
  assert.equal(isOwnListingAdvert({ ...own, currency: "USD" }, EARLY_LISTING()), false, "the same figure in another currency is not the same price");
  assert.equal(isOwnListingAdvert({ ...own, text: "Looking for a Maraval office, budget 7500" }, EARLY_LISTING()), false, "no advert wording at all: a request");
});

test("findInterest: stand alone, standalone, single family and detached are houses; flat style and bungalow style are not apartments", () => {
  const sale = findInterest("*SALE SEARCH*\nStand alone house only\nFlat/Bungalow style \n3-4 bedrooms \nPool").types;
  assert.ok(sale.includes("house"));
  assert.equal(sale.includes("apartment"), false);
  for (const text of ["a standalone place, 3 beds", "stand-alone, 3 beds", "single family 3 bed", "detached 3 bedroom"]) {
    const types = findInterest(text).types;
    assert.ok(types.includes("house"), text);
    assert.equal(types.includes("apartment"), false, text);
  }
  assert.equal(findInterest("Flat style 2 bed in Glencoe").types.includes("apartment"), false);
  assert.equal(findInterest("2 bed flat in Glencoe").types.includes("apartment"), true, "a flat is still an apartment");
});

const GLENCOE_HOUSE_ASK = (over: Partial<AutomatchAsk> = {}) =>
  ASK({ text: "Good morning. I need a house in Glencoe that’s unfurnished. 3 to 4 bedrooms.", area: "Glencoe", beds: 3, bedsMax: 4, budget: 2_500_000, type: "house", listingType: "sale", ...over });

test("the kind penalty: a house-only ask against an apartment that otherwise scores 90 is 60 (30 off, no cap), with the reason", () => {
  const ask = GLENCOE_HOUSE_ASK();
  const apartment = LISTING({ title: "5 bed apartment, Glencoe", listingType: "sale", area: "Glencoe", beds: 5, price: 2_300_000 });
  const house = LISTING({ title: "5 bed house, Glencoe", listingType: "sale", area: "Glencoe", beds: 5, price: 2_300_000 });
  assert.equal(scorePair(ask, house, { areaRelation: "same", now: NOW }).score, 90, "the same listing as a house scores 90");
  const s = scorePair(ask, apartment, { areaRelation: "same", now: NOW });
  assert.equal(s.score, 60);
  assert.equal(bandOf(s.score), "fair");
  assert.match(s.reason, /asked for a house only, listing is an apartment/);
  assert.doesNotMatch(s.reason, /cannot reach a strong match/);
});

test("the kind penalty: a house-only ask against a townhouse is not penalised", () => {
  const townhouse = LISTING({ title: "5 bed townhouse, Glencoe", listingType: "sale", area: "Glencoe", beds: 5, price: 2_300_000 });
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), townhouse).points, 0);
  const s = scorePair(GLENCOE_HOUSE_ASK(), townhouse, { areaRelation: "same", now: NOW });
  assert.equal(s.score, totalScore(s.parts), "no penalty");
});

test("the kind penalty: a stand alone ask (flat/bungalow style is a house) against a townhouse is penalised 30, with the reason", () => {
  const ask = ASK({ text: "*SALE SEARCH*\nStand alone house only\nFlat/Bungalow style \n3-4 bedrooms \nPool", area: "Glencoe", beds: 3, bedsMax: 4, type: "house", listingType: "sale" });
  const townhouse = LISTING({ title: "3 bed townhouse, Glencoe", listingType: "sale", area: "Glencoe", beds: 3 });
  assert.equal(kindMismatchPenalty(ask, townhouse).points, 30);
  const s = scorePair(ask, townhouse, { areaRelation: "same", now: NOW });
  assert.equal(s.score, totalScore(s.parts) - 30);
  assert.match(s.reason, /asked for a standalone house, listing is a townhouse/);
});

test("the kind penalty: an apartment or townhouse ask against a house is not penalised; an apartment-only ask against a house is (30)", () => {
  const house = LISTING({ title: "2 bed house, Westmoorings" });
  assert.equal(kindMismatchPenalty(ASK({ text: "Looking for a 2 or 3 bedroom apartment or townhouse", type: "apartment" }), house).points, 0, "names townhouse too");
  const apartmentOnly = ASK({ text: "Looking for a 2 bedroom apartment in Westmoorings", type: "apartment" });
  assert.equal(kindMismatchPenalty(apartmentOnly, house).points, 30);
  const s = scorePair(apartmentOnly, house, { areaRelation: "same", now: NOW });
  assert.equal(s.score, totalScore(s.parts) - 30);
  assert.match(s.reason, /asked for an apartment, listing is a house/);
});

test("the kind penalty: an apartment-only ask against a townhouse is not penalised", () => {
  const townhouse = LISTING({ title: "2 bed townhouse, Westmoorings" });
  assert.equal(kindMismatchPenalty(ASK({ text: "Looking for a 2 bedroom apartment in Westmoorings", type: "apartment" }), townhouse).points, 0);
});

test("the kind penalty: “home” alone names no kind, and a villa listing word is unknown: neither is penalised", () => {
  assert.equal(kindMismatchPenalty(ASK({ text: "Looking for a 3 bedroom home", type: "house" }), LISTING({ title: "3 bed apartment, Westmoorings" })).points, 0);
  assert.equal(kindMismatchPenalty(ASK({ type: "apartment" }), LISTING({ title: "Spanish Villas, Westmoorings" })).points, 0, "a villa listing is a development name");
  assert.equal(kindMismatchPenalty(ASK({ type: null }), LISTING({ title: "2 bed apartment, Westmoorings" })).points, 0, "a typeless ask names neither kind");
});

test("askOf: a parked, ignored, short-let or placeless record is left out; the development stands in for a missing area; USD is kept", () => {
  const row = { id: "r", area: "Westmoorings", development: null, beds: 2, price: 9000, currency: null, type: "apartment", listingType: "rent", lastSentAt: ago(1) };
  assert.deepEqual(askOf(row), { id: "r", area: "Westmoorings", beds: 2, budget: 9000, currency: "TTD", type: "apartment", listingType: "rent", lastSeenAt: row.lastSentAt });
  assert.equal(askOf({ ...row, status: "parked" }), null, "parked is left out");
  assert.equal(askOf({ ...row, status: "ignored" }), null, "ignored is left out");
  assert.equal(askOf({ ...row, listingType: "shortlet" }), null, "a short let can't match");
  assert.equal(askOf({ ...row, listingType: null }), null, "no sale or rent");
  assert.equal(askOf({ ...row, area: null, development: null }), null, "no place");
  assert.equal(askOf({ ...row, area: null, development: "Test Development" })?.area, "Test Development");
  assert.equal(askOf({ ...row, currency: "USD" })?.currency, "USD");
  assert.equal(askOf({ ...row, firstSentAt: ago(5) })?.postedAt, ago(5), "the first sight is the posted date");
  assert.equal(askOf({ ...row, firstSentAt: null })?.postedAt, undefined);
});

test("askOf uses a pending matchArea guess when the post has no parsed place, and the score reason does not name it", () => {
  const row = { id: "r", area: null, development: null, beds: 2, price: 9000, currency: "TTD", type: "apartment", listingType: "rent", lastSentAt: ago(1), matchArea: "Westmoorings" };
  const ask = askOf(row);
  assert.equal(ask?.area, "Westmoorings");
  assert.equal(ask?.areaGuess, true);
  assert.equal(askOf({ ...row, area: "Maraval" })?.areaGuess, undefined, "a parsed area wins and is not a guess");
  assert.equal(askOf({ ...row, matchArea: null }), null, "no place and no guess is still left out");
  const s = scorePair(ask!, LISTING({ area: "Westmoorings", title: "2 bed apartment, Westmoorings" }), { areaRelation: "same", now: NOW });
  assert.match(s.reason, /Same area/);
  assert.doesNotMatch(s.reason, /Westmoorings/);
});

/* ---- the node side: owner gate, the store, the CRM seam ---- */

const OWNER = "owner@1on1.example";
const AGENT = "agent@1on1.example";
const GATE = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example", BOPS_OWNER_EMAILS: OWNER };

/** One demand post in the shape the Periskope intake writes (demand.jsonl). Made-up sender and text. */
const DEMAND_ROW = (over: Record<string, unknown> = {}) => ({
  messageId: "msg-demand-1",
  chatId: "chat-test@g.us",
  groupName: "Test Group A",
  sentAt: ago(2),
  category: "buyer_request",
  senderPhone: "+18685550199",
  senderName: "Test Renter",
  area: "Westmoorings",
  price: 9000,
  currency: "TTD",
  beds: 2,
  type: "apartment",
  listingType: "rent",
  originalText: "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000",
  ...over,
});

function storeRoot(rows: Record<string, unknown>[], overrides: Record<string, unknown>[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "automatch-"));
  writeFileSync(join(root, "demand.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  if (overrides.length) writeFileSync(join(root, "kind-overrides.jsonl"), overrides.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return root;
}

function fakeSeam(listings: Listing[], agents: SeamAgent[] = []) {
  const calls = { listings: 0, agents: 0 };
  const seam: CrmSeam = {
    connected: true,
    async listings() {
      calls.listings++;
      return { status: "ok", listings };
    },
    async agents() {
      calls.agents++;
      return agents;
    },
  };
  return { seam, calls };
}

const DANA: SeamAgent = { id: 7, name: "Dana Holder", email: AGENT, phone: null };
const EVE: SeamAgent = { id: 8, name: "Eve Other", email: "eve@1on1.example", phone: null };
/** Three listings with the same terms: Dana holds the first, Eve the second, and the third is unassigned (agent 0). */
const HELD_BY_DANA = LISTING();
const HELD_BY_EVE = LISTING({ id: "2", title: "Second flat, Westmoorings", url: "https://1on1realtors.com/property/second-flat", agentId: 8 });
const UNASSIGNED = LISTING({ id: "3", title: "Third flat, Westmoorings", url: "https://1on1realtors.com/property/third-flat", agentId: 0 });

test("automatch is read by any signed-in staff member (owner: false for an agent); signed out reads neither the store nor the CRM", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam, calls } = fakeSeam([LISTING()], [DANA]);
  assert.deepEqual(await staffAutomatch({ email: null, env: GATE, root, seam, now: NOW }), { owner: false });
  assert.deepEqual(calls, { listings: 0, agents: 0 }, "signed out: the CRM isn't read");
  assert.equal(existsSync(join(root, SEARCH_DB)), false, "signed out: the search store isn't opened");

  const agent = await staffAutomatch({ email: AGENT, env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in agent && agent.owner === false && agent.demand === 1, "an agent gets the run's demand, owner false");
  assert.equal(calls.listings, 1, "the CRM is read for a signed-in agent, as for an owner");

  const view = await staffAutomatch({ email: OWNER, env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in view && view.owner === true);
  assert.equal(view.demand, 1);
  assert.equal(calls.listings, 2, "one CRM read for the agent, one for the owner");
});

test("an agent sees only the pairs on their own listings; an owner sees all of them, with each agent's count and the unassigned", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([HELD_BY_DANA, HELD_BY_EVE, UNASSIGNED], [DANA, EVE]);
  const agent = await staffAutomatch({ email: AGENT, env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in agent);
  assert.deepEqual(agent.pairs.map((p) => p.listing.agentId), [7], "Dana's listing only: not Eve's, not the unassigned one");
  assert.deepEqual([agent.strong, agent.fair], [1, 0], "the agent's strong and fair are recounted from what they see");
  assert.equal("agentCounts" in agent, false, "an agent never receives the breakdown");
  assert.equal("dedupe" in agent, false, "nor the run's folding counts, which cover every agent's pairs");
  assert.equal(agent.demand, 1, "demand, listings and asks stay the run's totals");
  assert.equal(agent.listings, 3);

  const owner = await staffAutomatch({ email: OWNER, env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in owner && owner.owner === true);
  assert.deepEqual(owner.pairs.map((p) => p.listing.agentId ?? 0).sort((a, b) => a - b), [0, 7, 8]);
  assert.deepEqual([owner.strong, owner.fair], [3, 0]);
  assert.ok("dedupe" in owner, "the owner's unfiltered view keeps the run's folding counts");
  assert.deepEqual(
    owner.agentCounts?.map((c) => [c.agentId, c.name, c.total]),
    [
      [7, "Dana Holder", 1],
      [8, "Eve Other", 1],
      [null, "Unassigned", 1],
    ],
    "the breakdown lists every assigned agent by name, Unassigned last",
  );
});

test("a non-owner's agent filter is ignored: asking for another agent or the unassigned gives only their own pairs", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([HELD_BY_DANA, HELD_BY_EVE, UNASSIGNED], [DANA, EVE]);
  for (const agentFilter of ["8", "unassigned", "7", "0"]) {
    const agent = await staffAutomatch({ email: AGENT, env: GATE, root, seam, areas: AREAS, now: NOW, agentFilter });
    assert.ok("pairs" in agent);
    assert.deepEqual(agent.pairs.map((p) => p.listing.agentId), [7], `?agent=${agentFilter} doesn't widen an agent's view`);
    assert.equal("agentCounts" in agent, false);
  }
});

test("an owner's agent filter narrows the pairs and the stats, but the breakdown still lists every agent", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([HELD_BY_DANA, HELD_BY_EVE, UNASSIGNED], [DANA, EVE]);
  const eve = await staffAutomatch({ email: OWNER, env: GATE, root, seam, areas: AREAS, now: NOW, agentFilter: "8" });
  assert.ok("pairs" in eve);
  assert.deepEqual(eve.pairs.map((p) => p.listing.agentId), [8]);
  assert.deepEqual([eve.strong, eve.fair], [1, 0]);
  assert.equal("dedupe" in eve, false, "a filtered view doesn't carry the whole run's folding counts");
  assert.deepEqual(eve.agentCounts?.map((c) => c.agentId), [7, 8, null], "every agent and Unassigned stay in the breakdown");

  const none = await staffAutomatch({ email: OWNER, env: GATE, root, seam, areas: AREAS, now: NOW, agentFilter: "unassigned" });
  assert.ok("pairs" in none);
  assert.deepEqual(none.pairs.map((p) => p.listing.agentId), [null]);

  const garbage = await staffAutomatch({ email: OWNER, env: GATE, root, seam, areas: AREAS, now: NOW, agentFilter: "Eve" });
  assert.ok("pairs" in garbage);
  assert.equal(garbage.pairs.length, 3, "a filter that isn't an id or 'unassigned' shows everything");
});

test("the agent is matched by email, whatever the case, and an unknown signed-in email sees no pairs", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const upper = { ...DANA, email: "AGENT@1ON1.EXAMPLE" };
  const { seam } = fakeSeam([HELD_BY_DANA, HELD_BY_EVE, UNASSIGNED], [upper, EVE]);
  const mixed = await staffAutomatch({ email: "Agent@1on1.example", env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in mixed);
  assert.deepEqual(mixed.pairs.map((p) => p.listing.agentId), [7], "Dana@ matches the CRM's upper-case email");

  const stranger = await staffAutomatch({ email: "stranger@1on1.example", env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in stranger);
  assert.equal(stranger.owner, false);
  assert.deepEqual([stranger.pairs.length, stranger.strong, stranger.fair], [0, 0, 0], "not in the CRM: no pairs, no counts");
});

test("an owner who is not a CRM agent still sees every pair and the breakdown, not an empty agent view", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([HELD_BY_DANA, HELD_BY_EVE, UNASSIGNED], [DANA, EVE]);
  const env = {
    ...GATE,
    BOPS_ALLOWED_EMAILS: "@1on1realtors.com,@1on1.example",
    BOPS_OWNER_EMAILS: "miles@simplyintense.com,admin@1on1realtors.com,miles@1on1realtors.com",
  };
  const owner = await staffAutomatch({ email: "miles@1on1realtors.com", env, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in owner && owner.owner === true, "miles@1on1realtors.com is an owner even with no CRM agent record");
  assert.deepEqual(owner.pairs.map((p) => p.listing.agentId ?? 0).sort((a, b) => a - b), [0, 7, 8], "every pair, including unassigned");
  assert.ok(owner.agentCounts && owner.agentCounts.length === 3, "the Assigned to agents breakdown is present");
  assert.equal("dedupe" in owner, true);

  const mixed = await staffAutomatch({ email: "Miles@1on1Realtors.com", env, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in mixed && mixed.owner === true && mixed.pairs.length === 3);

  const agent = await staffAutomatch({ email: AGENT, env, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in agent && agent.owner === false);
  assert.deepEqual(agent.pairs.map((p) => p.listing.agentId), [7], "regular agents stay scoped to their own listings");
  assert.equal("agentCounts" in agent, false);
});

test("an agent with no listings gets an empty view, not an error", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([HELD_BY_EVE, UNASSIGNED], [DANA, EVE]);
  const agent = await staffAutomatch({ email: AGENT, env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.ok("pairs" in agent);
  assert.deepEqual([agent.pairs, agent.strong, agent.fair], [[], 0, 0]);
  assert.equal(agent.demand, 1, "the run's demand is still the run's");
});

test("an owner sees the same-area pair with the holder's name, the stored post, and the score", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const { seam } = fakeSeam([LISTING()], [DANA]);
  const view = await loadAutomatch({ root, seam, areas: AREAS, now: NOW });
  assert.equal(view.crmText, null);
  assert.equal(view.listings, 1);
  assert.equal(view.pairs.length, 1);
  const [row] = view.pairs;
  // Posted 2 days ago: recency is full 15, so 25 + 30 + 20 + 10 + 15 is 100.
  assert.equal(row.score, 100);
  assert.equal(row.band, "strong");
  assert.equal(row.listing.agentName, "Dana Holder");
  assert.equal(row.listing.url, "https://1on1realtors.com/property/test-flat-westmoorings");
  assert.equal(row.ask.senderName, "Test Renter");
  assert.equal(row.ask.originalText, "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000", "the contact's message is threaded through for the alert and the reply");
  assert.equal("groupName" in row.ask || "chatName" in row.ask, false, "no group name on the row");
  assert.match(row.ask.postId ?? "", /^[0-9a-f]{24}$/);
  assert.deepEqual([view.strong, view.fair], [1, 0]);
});

test("parked and ignored demand is left out of the count and the pairs", async () => {
  // Different senders, so the store's cross-post folding can't merge these into the open ask.
  const root = storeRoot(
    [
      DEMAND_ROW(),
      DEMAND_ROW({ messageId: "msg-demand-2", senderPhone: "+18685550198", senderName: "Parked Person" }),
      DEMAND_ROW({ messageId: "msg-demand-3", senderPhone: "+18685550197", senderName: "Ignored Person" }),
    ],
    [
      { messageId: "msg-demand-2", status: "parked", at: ago(1) },
      { messageId: "msg-demand-3", status: "ignored", at: ago(1) },
    ],
  );
  const { seam } = fakeSeam([LISTING()], [DANA]);
  const view = await loadAutomatch({ root, seam, areas: AREAS, now: NOW });
  assert.equal(view.demand, 1, "only the open ask is considered");
  assert.equal(view.pairs.length, 1);
  assert.equal(view.pairs[0].ask.senderName, "Test Renter");
});

test("a CRM that isn't connected gives the honest notice and no pairs; an unreachable one says so", async () => {
  const root = storeRoot([DEMAND_ROW()]);
  const notConnected = await loadAutomatch({ root, seam: NOT_CONNECTED, now: NOW });
  assert.equal(notConnected.crmText, CRM_NOT_CONNECTED_TEXT);
  assert.deepEqual(notConnected.pairs, []);
  assert.equal(notConnected.listings, 0);
  assert.equal(notConnected.demand, 1, "the demand is still counted");

  const down = liveCrmSeam({ listings: () => Promise.reject(new Error("down")), agents: () => Promise.reject(new Error("down")) });
  const unreachable = await loadAutomatch({ root, seam: down, now: NOW });
  assert.equal(unreachable.crmText, CRM_UNREACHABLE_TEXT);
  assert.deepEqual(unreachable.pairs, []);
});

test("the CLI prints the counts and the top pairs, and never a phone number or an email", () => {
  const root = storeRoot([DEMAND_ROW()]);
  const cli = new URL("../cli/automatch.ts", import.meta.url).pathname;
  // A bare environment: no CRM settings, so the CLI reads no listings and must say so.
  const out = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "--root", root], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.match(out, /Demand considered: 1 /);
  assert.match(out, /Active CRM listings: 0/);
  assert.match(out, /CRM not connected/);
  assert.doesNotMatch(out, /868|555|@/, "no phone number or email");
  assert.doesNotMatch(out, /Test Renter/, "the sender's name isn't printed either");
});

/* ---------------- ranged budgets (budget_min to budget_max) ---------------- */

/** A sale house with a budget range: the ceiling in `budget`, the floor in `budgetMin`. Invented listings only. */
const RANGE_ASK = (over: Partial<AutomatchAsk> = {}) => ASK({ listingType: "sale", type: "house", beds: 4, budget: 6_500_000, budgetMin: 3_000_000, ...over });
const HOUSE_AT = (price: number, over: Partial<Listing> = {}) => LISTING({ listingType: "sale", beds: 4, title: "Test house", price, ...over });
const priceScore = (ask: Partial<AutomatchAsk>, price: number) => scorePair(RANGE_ASK(ask), HOUSE_AT(price), { areaRelation: "same", now: NOW });

test("a range: anywhere from the floor to the ceiling, the ends included, is full price points", () => {
  for (const price of [3_000_000, 3_500_000, 5_000_000, 6_500_000]) assert.equal(priceScore({}, price).parts.price, 25, `TT$${price}`);
  assert.match(priceScore({}, 3_500_000).reason, /TT\$3\.5m fits TT\$3m–6\.5m budget/);
});

test("a range: under the floor or over the ceiling is linear to 0 at 30% past the edge, and the reason says how far", () => {
  const under = priceScore({}, 2_550_000);
  assert.ok(Math.abs(under.parts.price - 12.5) < 1e-9, "15% under the floor is half");
  assert.match(under.reason, /15% under the TT\$3m–6\.5m budget/);
  assert.ok(priceScore({}, 2_130_000).parts.price > 0, "29% under the floor keeps a small positive");
  assert.equal(priceScore({}, 2_100_000).parts.price, 0, "30% under the floor is zero");
  assert.equal(priceScore({}, 2_000_000).parts.price, 0, "past 30% under stays zero");

  const over = priceScore({}, 7_000_000);
  assert.ok(Math.abs(over.parts.price - 25 * (1 - (0.5 / 6.5) / 0.3)) < 1e-9, "about 8% over the ceiling keeps part of the points");
  assert.match(over.reason, /8% over the TT\$3m–6\.5m budget/);
  assert.equal(priceScore({}, 8_450_000).parts.price, 0, "30% over the ceiling is zero");
  assert.equal(priceScore({}, 8_500_000).parts.price, 0);
});

test("a floor with no ceiling is an unknown budget: no price points and 'no budget given', and it is still eligible above the floor", async () => {
  const minOnly = { budget: null, budgetMin: 3_000_000 };
  for (const price of [2_700_000, 3_000_000, 4_000_000, 20_000_000]) {
    assert.equal(priceScore(minOnly, price).parts.price, 0, `TT$${price}`);
    assert.match(priceScore(minOnly, price).reason, /no budget given/);
  }
  assert.doesNotMatch(priceScore(minOnly, 4_000_000).reason, /minimum|fits/);
  const pairs = await automatchPairs([RANGE_ASK(minOnly)], [HOUSE_AT(20_000_000)], AREAS, NOW);
  assert.equal(pairs.length, 1, "no ceiling: a far-above-floor house is eligible");
});

test("a region asked for by name is 20 area points for a listing in it; a named place is 30, and the reason says which", () => {
  const inRegion = scoreOf({ area: "North West" }, {});
  assert.equal(inRegion.parts.area, 20);
  assert.equal(inRegion.parts.price + inRegion.parts.beds + inRegion.parts.saleRent + inRegion.parts.kind + inRegion.parts.recency, 70, "every other part is full");
  assert.equal(inRegion.score, 74, "a region-only ask is capped below strong (REGION_ONLY_SCORE_CAP), so 90 becomes 74");
  assert.match(inRegion.reason, /^In region \(North West\), /);
  assert.match(inRegion.reason, /region only, cannot reach a strong match/);
  assert.equal(scoreOf({ area: "Westmoorings" }, {}).parts.area, 30);
  assert.match(scoreOf({ area: "Westmoorings" }, {}).reason, /^Same area \(Westmoorings\), /);
  assert.equal(scoreOf({ area: "Central locations" }, {}).parts.area, 30, "the Central group is a named group, not a region");
});

test("a single budget has no floor: under the figure is full, however far under (the eligibility band is the only floor)", () => {
  const single = ASK({ listingType: "sale", budget: 6_500_000 });
  assert.equal(scorePair(single, HOUSE_AT(1_000_000), { areaRelation: "same", now: NOW }).parts.price, 25);
  assert.match(scorePair(single, HOUSE_AT(1_000_000), { areaRelation: "same", now: NOW }).reason, /within TT\$6\.5m budget/);
});

test("automatchPairs gives a range's listings the range: 3.5M and 5M in, 7M in with a lower price score, 2M and 8.5M out", async () => {
  const listings = [3_500_000, 5_000_000, 2_000_000, 7_000_000, 8_500_000].map((price) => HOUSE_AT(price, { id: `p${price}` }));
  const pairs = await automatchPairs([RANGE_ASK({ id: "ask", area: "Westmoorings" })], listings, AREAS, NOW);
  assert.deepEqual(pairs.map((p) => p.listing.id).sort(), ["p3500000", "p5000000", "p7000000"]);
  const seven = pairs.find((p) => p.listing.id === "p7000000");
  assert.ok(seven && seven.parts.price > 0 && seven.parts.price < 25);
});

/* ---------------- thin results: widen suggestions ---------------- */

const THIN = { sources: ["crm"], locations: ["Chaguanas"], budgetMax: 9000, currency: "TTD" as const, bedrooms: 3, scores: [82, 74], regionOf: (p: string) => (p === "Chaguanas" ? "Central" : null) };

test("a thin CRM-only brief: suggestions to add WhatsApp and Online, a 15% higher budget, one bedroom fewer, and the parent region, in that order", () => {
  const s = widenSuggestions(THIN);
  assert.deepEqual(s?.map((x) => x.id), ["include-whatsapp", "include-online", "widen-budget", "relax-bedrooms", "expand-region-central"]);
  const patch = (id: string) => s?.find((x) => x.id === id)?.patch;
  assert.deepEqual(patch("include-whatsapp"), { sources: ["crm", "whatsapp"] });
  assert.deepEqual(patch("include-online"), { sources: ["crm", "online"] });
  assert.deepEqual(patch("widen-budget"), { budget_max: 10_350 });
  assert.deepEqual(patch("relax-bedrooms"), { bedrooms_min: 2 });
  assert.deepEqual(patch("expand-region-central"), { location: ["Chaguanas", "Central"] });
});

test("a strong result (three matches at 70 or more) has no suggestions; two at 70 or more and a 69 is still thin", () => {
  assert.equal(widenSuggestions({ ...THIN, scores: [90, 80, 70] }), null);
  assert.notEqual(widenSuggestions({ ...THIN, scores: [90, 80, 69] }), null);
  assert.notEqual(widenSuggestions({ ...THIN, scores: [] }), null, "no matches at all is thin");
});

test("a source already asked for, no budget, a bedroom count under 2, a region the brief has, and a region or island give no suggestion", () => {
  const ids = (o: Partial<Parameters<typeof widenSuggestions>[0]>) => widenSuggestions({ ...THIN, ...o })?.map((x) => x.id);
  assert.deepEqual(ids({ sources: ["crm", "whatsapp", "online"], budgetMax: null, bedrooms: 1 }), ["expand-region-central"]);
  assert.deepEqual(ids({ locations: ["Chaguanas", "Central"] }), ["include-whatsapp", "include-online", "widen-budget", "relax-bedrooms"]);
  assert.deepEqual(ids({ locations: ["Tobago"], regionOf: () => "Tobago" }), ["include-whatsapp", "include-online", "widen-budget", "relax-bedrooms"], "a region or island is not expanded");
  assert.deepEqual(ids({ locations: ["Central locations"], regionOf: () => "Central" }), ["include-whatsapp", "include-online", "widen-budget", "relax-bedrooms"], "the Central group is not expanded");
});

test("two places in one region give one region suggestion; a USD budget is labelled in US$; nothing names the internal tools", () => {
  const s = widenSuggestions({ ...THIN, locations: ["Chaguanas", "Couva"], regionOf: () => "Central", budgetMax: 500_000, currency: "USD" });
  assert.equal(s?.filter((x) => x.id.startsWith("expand-region")).length, 1);
  assert.deepEqual(s?.find((x) => x.id === "expand-region-central")?.patch, { location: ["Chaguanas", "Couva", "Central"] });
  assert.equal(s?.find((x) => x.id === "widen-budget")?.description, "Look up to US$575k instead of US$500k.");
  assert.doesNotMatch(JSON.stringify(s), /periskope|bops/i);
});

test("area lookups: each name is resolved once, a few at a time, and the pairs are the same as with an instant resolver", async () => {
  const names = ["Westmoorings", "Glencoe", "Diego Martin", "Chaguanas"];
  const listings = names.flatMap((area, i) => [LISTING({ id: `l${i}`, area, title: `Flat, ${area}` }), LISTING({ id: `m${i}`, area, title: `Other flat, ${area}`, price: 8500 })]);
  const asks = names.map((area, i) => ASK({ id: `a${i}`, area }));
  let inFlight = 0;
  let peak = 0;
  const calls = new Map<string, number>();
  const slow: AreaResolver = {
    lookup: (text) => AREAS.lookup(text),
    resolve: async (text) => {
      calls.set(text, (calls.get(text) ?? 0) + 1);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return AREAS.resolve(text);
    },
  };
  const got = await automatchPairs(asks, listings, slow, NOW);
  const want = await automatchPairs(asks, listings, AREAS, NOW);
  assert.deepEqual(got.map((p) => [p.ask.id, p.listing.id, p.score]), want.map((p) => [p.ask.id, p.listing.id, p.score]));
  assert.ok(got.length > 0);
  assert.ok([...calls.values()].every((n) => n === 1), "each name once");
  assert.ok(peak > 1 && peak <= AREA_LOOKUPS_AT_ONCE, `peak ${peak}`);
});

test("the kind check reads the CRM style when the title names no kind: a house-only or standalone ask against apartment-townhouse is penalised, an apartment or townhouse ask is not", () => {
  const style = LISTING({ title: "5 bed, Glencoe", style: "apartment-townhouse", listingType: "sale", area: "Glencoe", beds: 5, price: 2_300_000 });
  const houseOnly = kindMismatchPenalty(GLENCOE_HOUSE_ASK(), style);
  assert.equal(houseOnly.points, 30);
  assert.equal(houseOnly.text, "asked for a house only, listing is an apartment or townhouse");
  const standalone = ASK({ text: "*SALE SEARCH*\nStand alone house only\n3-4 bedrooms", area: "Glencoe", beds: 3, bedsMax: 4, type: "house", listingType: "sale" });
  assert.equal(kindMismatchPenalty(standalone, style).points, 30);
  assert.equal(kindMismatchPenalty(ASK({ text: "Looking for a 3 bedroom apartment in Glencoe", type: "apartment", area: "Glencoe" }), style).points, 0);
  assert.equal(kindMismatchPenalty(ASK({ text: "Looking for a 3 bedroom townhouse in Glencoe", type: "townhouse", area: "Glencoe" }), style).points, 0);
  const s = scorePair(GLENCOE_HOUSE_ASK(), style, { areaRelation: "same", now: NOW });
  assert.equal(s.score, totalScore(s.parts) - 30);
  assert.match(s.reason, /asked for a house only, listing is an apartment or townhouse/);
});

test("the kind check: no style (or an empty one) is today's behaviour, and a title that names a kind wins over the style", () => {
  const plain = LISTING({ title: "5 bed, Glencoe", listingType: "sale", area: "Glencoe", beds: 5 });
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), plain).points, 0);
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), { ...plain, style: null }).points, 0);
  const titledTownhouse = LISTING({ title: "5 bed townhouse, Glencoe", style: "apartment-townhouse", listingType: "sale", area: "Glencoe", beds: 5 });
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), titledTownhouse).points, 0, "the title says townhouse");
});

test("the kind check: a house style is a house, so an apartment-only ask against it is penalised (30), and a house-only ask is not", () => {
  const house = LISTING({ title: "3 bed, Westmoorings", style: "house" });
  const apartmentOnly = ASK({ text: "Looking for a 2 bedroom apartment in Westmoorings", type: "apartment" });
  const s = kindMismatchPenalty(apartmentOnly, house);
  assert.equal(s.points, 30);
  assert.equal(s.text, "asked for an apartment, listing is a house");
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), { ...house, title: "3 bed, Glencoe" }).points, 0);
});

test("a penthouse title is an apartment: a house-only ask against a penthouse is penalised", () => {
  assert.equal(typeOfTitle("La Fontaine penthouse, Westmoorings"), "apartment");
  const penthouse = LISTING({ title: "3 bed penthouse, Glencoe", listingType: "sale", area: "Glencoe", beds: 3 });
  assert.equal(kindMismatchPenalty(GLENCOE_HOUSE_ASK(), penthouse).points, 30);
});

test("the category: CRM style then usage decide the kind check (commercial or residential asks are excluded); only when both are empty do the title and kind rules decide", () => {
  const commercialAsk = REQ({ propertyType: "commercial" });
  const residentialAsk = REQ({ propertyType: "apartment" });
  const apartment = LISTING({ title: "2 bed apartment, Westmoorings", listingType: "sale" });
  assert.equal(fitsOurListing(commercialAsk, { ...apartment, usage: "residential" }), false, "usage residential is a hard exclude for a commercial ask");
  assert.equal(fitsOurListing(commercialAsk, { ...apartment, usage: "commercial" }), true);
  assert.equal(fitsOurListing(commercialAsk, { ...apartment, usage: "agricultural" }), false, "agricultural is land");
  assert.equal(fitsOurListing(residentialAsk, { ...apartment, usage: "commercial" }), false, "usage commercial is a hard exclude for a residential ask");
  assert.equal(fitsOurListing(residentialAsk, { ...apartment, usage: "residential" }), true);
  assert.equal(fitsOurListing(commercialAsk, { ...apartment, usage: null }), false, "usage empty: the title says residential");
  const office = LISTING({ title: "Office, Westmoorings", listingType: "sale" });
  assert.equal(fitsOurListing(commercialAsk, office), true, "usage empty: the title says office, as before");
  assert.equal(fitsOurListing(commercialAsk, { ...office, style: "warehouse", usage: "residential" }), true, "style warehouse is commercial");
  assert.equal(categoryOfListing({ ...apartment, style: "land" }), "land");
  assert.equal(categoryOfListing({ ...apartment, style: "venue", usage: "residential" }), "commercial");
  assert.equal(categoryOfListing({ ...apartment, style: "house", usage: null }), "residential", "house gives no category: the title rules");
  assert.equal(categoryOfListing({ ...apartment, usage: "agricultural" }), "land");
  assert.equal(categoryOfListing({ ...apartment, style: null, usage: null }), "residential");
});

const REQ = (over: Partial<LiveRequest> = {}): LiveRequest => ({
  intent: "buy",
  area: "Westmoorings",
  beds: null,
  propertyType: "apartment",
  priceMin: null,
  priceMax: null,
  currency: "TTD",
  monthly: false,
  ...over,
});

/** The features test asks: a residential apartment ask with the feature words in its text. */
const FEAT_ASK = (text: string, over: Partial<AutomatchAsk> = {}) => ASK({ text: `Looking for a 2 bed apartment in Westmoorings, ${text}`, type: "apartment", ...over });

test("features: a named feature the listing has adds 3, one it lacks takes 5 off, with the reasons; the part is in the score", () => {
  const ask = FEAT_ASK("with a pool and gym");
  const s = scorePair(ask, LISTING({ features: ["pool"] }), { areaRelation: "same", now: NOW });
  assert.equal(s.parts.features, -2, "pool +3, gym -5");
  assert.match(s.reason, /has pool, no gym listed/);
  assert.equal(s.score, totalScore(s.parts));
  const both = scorePair(ask, LISTING({ features: ["pool", "gym"] }), { areaRelation: "same", now: NOW });
  assert.equal(both.parts.features, 6);
  assert.equal(both.score, totalScore(both.parts));
  assert.ok(both.score > s.score);
});

test("features: a listing with no features list (or an empty one) is unchanged, and so is an ask that names none", () => {
  const ask = FEAT_ASK("with a pool and gym");
  const plain = scorePair(ask, LISTING(), { areaRelation: "same", now: NOW });
  assert.equal(plain.parts.features, undefined);
  assert.doesNotMatch(plain.reason, /listed|has pool/);
  assert.equal(scorePair(ask, LISTING({ features: [] }), { areaRelation: "same", now: NOW }).score, plain.score);
  const noNamed = FEAT_ASK("close to the shops");
  const withList = scorePair(noNamed, LISTING({ features: ["pool"] }), { areaRelation: "same", now: NOW });
  assert.equal(withList.parts.features, undefined, "the ask names no feature");
  assert.equal(withList.score, scorePair(noNamed, LISTING(), { areaRelation: "same", now: NOW }).score);
});

test("features: the hits are capped at 6 and the misses at 10; the score stays 0 to 100 and a feature never excludes", () => {
  const ask = FEAT_ASK("with a pool, gym, garden and balcony");
  const all = scorePair(ask, LISTING({ features: ["pool", "gym", "garden", "balcony"] }), { areaRelation: "same", now: NOW });
  assert.equal(all.parts.features, 6, "four hits would be 12; capped at 6");
  assert.ok(all.score >= 0 && all.score <= 100);
  const none = scorePair(ask, LISTING({ features: ["security"] }), { areaRelation: "same", now: NOW });
  assert.equal(none.parts.features, -10, "four misses would be 20; capped at 10");
  assert.equal(none.score, Math.max(0, totalScore(none.parts)));
  assert.equal(fitsOurListing(REQ({ propertyType: "apartment", beds: 2 }), LISTING({ features: ["security"], listingType: "sale" })), true, "features never exclude");
});

test("features: a feature the ask names with 'security deposit' is not security; security alone is", () => {
  const deposit = FEAT_ASK("one month security deposit");
  assert.equal(scorePair(deposit, LISTING({ features: ["gym"] }), { areaRelation: "same", now: NOW }).parts.features, undefined);
  const secure = FEAT_ASK("with 24 hour security");
  assert.equal(scorePair(secure, LISTING({ features: ["gym"] }), { areaRelation: "same", now: NOW }).parts.features, -5);
});

test("features: office space counts for a residential ask only; the pet, parking and appliance phrases count", () => {
  const home = ASK({ text: "Need a 2 bed apartment with a home office", type: "apartment" });
  assert.equal(scorePair(home, LISTING({ features: ["gym"] }), { areaRelation: "same", now: NOW }).parts.features, -5);
  const commercial = ASK({ text: "Need office space in Westmoorings", type: "commercial", beds: null });
  assert.equal(scorePair(commercial, LISTING({ features: ["gym"] }), { areaRelation: "same", now: NOW }).parts.features, undefined);
  const pets = FEAT_ASK("pets allowed, parking and kitchen appliances");
  assert.equal(scorePair(pets, LISTING({ features: ["pet_friendly", "parking_spaces", "kitchen_apps"] }), { areaRelation: "same", now: NOW }).parts.features, 6);
});

test("price points on the 30% band: 29% over keeps a small positive part and says '% over the budget'; 30% over is 0; 15% over is half", () => {
  const over29 = scoreOf({ budget: 9000 }, { price: 11_610 });
  assert.ok(over29.parts.price > 0 && over29.parts.price < 1, "29% over is a small positive");
  assert.match(over29.reason, /29% over the TT\$\S+ budget/);
  assert.ok(Math.abs(scoreOf({ budget: 9000 }, { price: 10_350 }).parts.price - 12.5) < 1e-9, "15% over is half");
  const over30 = scoreOf({ budget: 9000 }, { price: 11_700 });
  assert.equal(over30.parts.price, 0, "30% over is 0");
  assert.match(over30.reason, /30% over the TT\$\S+ budget/, "the pair still says how far over");
  assert.equal(scoreOf({ budget: 9000 }, { price: 6_390 }).parts.price, 25, "a single budget: 29% under still gets the full 25");
});

test("the lot score is unchanged by the price band: LOT_BAND is 0.2, 25% short of the lot is 0, 10% short is half", () => {
  assert.equal(LOT_BAND, 0.2);
  const lotAsk = { min: 10_000, max: null };
  assert.equal(lotFit(lotAsk, 7_500)?.points, 0, "25% short is 0");
  assert.ok(Math.abs((lotFit(lotAsk, 9_000)?.points ?? -1) - 12.5) < 1e-9, "10% short is half of the lot's 25");
});

test("automatchPairs on the price band: a rent 29% over is a pair; 31% over is not", async () => {
  const ask = ASK({ id: "band-ask" }); // Westmoorings rent, 2 beds, budget TT$9,000
  const listings = [
    LISTING({ id: "in-band", title: "Flat in band, Westmoorings", price: 11_610 }),
    LISTING({ id: "past-band", title: "Flat past band, Westmoorings", price: 11_790 }),
  ];
  const pairs = await automatchPairs([ask], listings, AREAS, NOW);
  assert.deepEqual(pairs.map((p) => p.listing.id), ["in-band"]);
  assert.ok(pairs[0].parts.price > 0 && pairs[0].parts.price < 1, "the 29%-over pair keeps a small price part");
});

test("a request from the listing agent's second number is not paired with their own listing; a buyer's request on it is kept", async () => {
  // Dana posts from a second WhatsApp number that isn't the phone on her CRM row (DANA.phone is null): REALTY_AGENT_ALT_PHONES says it's hers.
  const ownAltPost = DEMAND_ROW({ messageId: "msg-dana-second-number", senderPhone: "+18685550177" });
  const buyerPost = DEMAND_ROW({ messageId: "msg-buyer-request", senderPhone: "+18685550199" });
  const root = storeRoot([ownAltPost, buyerPost]);
  const { seam } = fakeSeam([HELD_BY_DANA], [DANA]);
  const senders = (r: Awaited<ReturnType<typeof loadAutomatch>>) => r.pairs.map((p) => [p.ask.senderPhone, p.listing.agentId]);

  const unset = await loadAutomatch({ env: GATE, root, seam, areas: AREAS, now: NOW });
  assert.deepEqual(senders(unset).sort(), [["+18685550177", 7], ["+18685550199", 7]], "without the alt phone, Dana's post is still a pair (the bug)");

  const altEnv = { ...GATE, REALTY_AGENT_ALT_PHONES: JSON.stringify({ "7": ["+18685550177"] }) };
  const set = await loadAutomatch({ env: altEnv, root, seam, areas: AREAS, now: NOW });
  assert.deepEqual(senders(set), [["+18685550199", 7]], "with it, Dana's own post is left out and the buyer's stays on her listing");
  assert.equal(set.demand, 2, "demand is still the run's total");
});
