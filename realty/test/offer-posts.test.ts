import assert from "node:assert/strict";
import { test } from "node:test";
import { categoryOf, interpret, listingSignals, offerSignals } from "../flow/periskope.ts";

// Invented posts, paraphrased in the shape of real WhatsApp copy. Line breaks follow the rules under test.

const EXECUTIVE_RENTAL = `✨ EXECUTIVE RENTAL | CARENAGE Refined Coastal Living | Fully Furnished
A sophisticated top-floor 3-bedroom residence in sought-after Carenage, designed for executives seeking comfort, privacy and convenience.
✔️ Master Ensuite
✔️ Fully Furnished
✔️ AC Throughout
💰 TT$12,000/month
📍 Some Crescent`;

const GARDENS_FOR_SALE = `_*Some Gardens, Dickson Ave, Diego Martin End Unit For Sale $2.575M*_
• 3 Bedrooms
• 2 Full Bathrooms
• 1,600 sq ft
• Large private garden
• Needs upgrades
• $450 maintenance`;

const SANTA_CRUZ_APARTMENTS = `Santa Cruz 2 bedroom 2 bathroom Apartments for Rent Looking for a beautiful, comfortable and modern place to call home? We have 2 brand-new apartments available for rent!
✨ Apartment Features:
• 2 bedrooms, 2 bathrooms
• Fitted kitchen
• Secure parking
TT$6,500`;

const CHAMPS_FLEURS_OFFICE = `*100A Some Road*
*CHAMPS FLEURS*
*TT$30,000 + VAT*
▫️Approx. 2,800 sq. ft.
• Large Open-Plan
• Conference Room
• Kitchen Area
• Wired for Internet
_Ideal for professional offices or other commercial uses seeking a strategic location._`;

const MARAVAL_OFFICE_FOR_RENT = `SOFT COMMERCIAL / PROFESSIONAL / OFFICE SPACE FOR RENT
📍 Early, Saddle Road, Maraval Looking for a well-located space for your business? This 640 sq. ft. space is an excellent opportunity for a growing firm. TT$7,000`;

const COMMERCIAL_ANYONE = `PRIME COMMERCIAL PROPERTY FOR RENT | ST. CLAIR
• Approx. 30 offices + boardroom
• 25 parking spaces
• Renting as is, needs renovations
TT$40,000 per month. A negotiable rate can be discussed for anyone interested in renting both buildings.`;

const RISELAND_LAND = `🏝️ INVESTMENT OPPORTUNITY – RISELAND, TOBAGO
💰 $850,000
📐 7,850+ SQ. FT. FREEHOLD LAND
✔️ Sea views
✔️ Road frontage
Ideal for investors and developers looking to secure freehold land`;

test("the six offers read as listings for rent or sale, not requests", () => {
  const offers: [string, string, "listing_for_rent" | "listing_for_sale" | "cobroke"][] = [
    [EXECUTIVE_RENTAL, "executive rental", "listing_for_rent"],
    [GARDENS_FOR_SALE, "gardens for sale", "listing_for_sale"],
    [SANTA_CRUZ_APARTMENTS, "santa cruz apartments", "listing_for_rent"],
    [CHAMPS_FLEURS_OFFICE, "champs fleurs office", "cobroke"],
    [MARAVAL_OFFICE_FOR_RENT, "maraval office", "listing_for_rent"],
    [RISELAND_LAND, "riseland land", "listing_for_sale"],
  ];
  for (const [text, name, category] of offers) {
    assert.equal(offerSignals(text), true, name);
    assert.equal(categoryOf(interpret(text), text).category, category, name);
  }
});

test("an offer with no sale or rent word is supply when its copy says seeking; with no demand word at all it stays as it was", () => {
  assert.equal(offerSignals(CHAMPS_FLEURS_OFFICE), true);
  assert.equal(interpret(CHAMPS_FLEURS_OFFICE).kind, "cobroke_listing");
  const quiet = CHAMPS_FLEURS_OFFICE.replace(/\n_Ideal.*$/, "");
  assert.equal(interpret(quiet).kind, "other", "a post that read as neither side is left alone");
});

test("a bare \"anyone interested\" in an offer is not a request word", () => {
  assert.equal(offerSignals(COMMERCIAL_ANYONE), true);
  assert.equal(categoryOf(interpret(COMMERCIAL_ANYONE), COMMERCIAL_ANYONE).category, "listing_for_rent");
  assert.equal(offerSignals("Anyone have a flat for rent in St Ann's, TT$9,000"), false);
});

test("marketing copy with a mid-sentence seeking, looking for, or needs upgrades is an offer", () => {
  assert.equal(offerSignals(EXECUTIVE_RENTAL), true, "seeking");
  assert.equal(offerSignals(SANTA_CRUZ_APARTMENTS), true, "looking for");
  assert.equal(offerSignals(GARDENS_FOR_SALE), true, "needs upgrades");
  assert.equal(offerSignals(RISELAND_LAND), true, "looking to secure");
});

test("the requests stay requests: rental_request or buyer_request", () => {
  const requests: [string, "rental_request" | "buyer_request"][] = [
    ["RENTAL SEARCH | NEWTOWN\nLooking for office space for a small firm\n• Budget: TT$6,000 monthly", "rental_request"],
    ["🔎 SEARCH: RENTAL 📍 West 🛏️ 2 or 3 Bedrooms 💰 Up to $7,500 Please PM me with any options", "rental_request"],
    ["*PROPERTY WANTED – 2-BEDROOM HOUSE FOR RENT*\nWe are seeking a 2-bedroom house for a client in Maraval.\nBudget: TT$9,000", "rental_request"],
    ["Seeking an apartment for immediate occupancy.\n• Budget: TT$7,000", "rental_request"],
    ["Client looking for a 3 bed house for rent in Petit Valley, budget up to TT$15000", "rental_request"],
    ["Any ground floor units for sale?", "buyer_request"],
    ["Anyone have a 2 bed in Maraval for rent? 6k", "rental_request"],
    ["Need 3 bed Westmoorings 8000 rent", "rental_request"],
    ["WTB 4 bed Cascade", "buyer_request"],
    ["My client has a budget of 3m and is looking for a house in Maraval", "buyer_request"],
    ["URGENTLY looking for 3 bedrooms pet friendly in the WEST. Max $8,000. Kindly send any available listings", "rental_request"],
  ];
  for (const [text, category] of requests) {
    assert.equal(categoryOf(interpret(text), text).category, category, text);
    assert.equal(offerSignals(text), false, text);
    assert.equal(listingSignals(text), false, text);
  }
});

test("a budget-only rental ask with no demand word is not an offer, and stays other as it was", () => {
  const text = "3 bed house rental in Petit Valley, budget up to TT$15000";
  assert.equal(offerSignals(text), false);
  assert.equal(listingSignals(text), false);
  assert.equal(categoryOf(interpret(text), text).category, "other");
});

// Each guard is paired with a for-rent price, which would make the post an offer without the guard.
// listingSignals is not asserted here: its existing headline rule can still read a line like "House for rent in …" as an ad.
const GUARDED: [string, string][] = [
  ["ask: a question about what is available", "Any units for rent in Maraval TT$8,000 monthly?"],
  ["ask: a search heading", "Sale search: 3 bed in Maraval, for sale, TT$1.5M"],
  ["request word: wanted", "Wanted: house for rent in St Ann's, TT$9,000"],
  ["request word: budget", "House for rent in St Ann's. Budget TT$9,000"],
  ["request word: please send", "House for rent in St Ann's, TT$9,000. Please send photos"],
  ["request word: pm me", "Flat for rent in St Ann's TT$9,000 PM me"],
  ["request word: anyone", "Anyone with a flat for rent in St Ann's, TT$9,000?"],
  ["first person: I am looking", "I am looking for a flat for rent, TT$9,000"],
  ["client: is seeking", "The client is seeking a flat for rent, TT$9,000"],
  ["client: plural clients are looking", "Two clients are looking for a flat for rent, TT$9,000"],
  ["urgent: desperately seeking", "Desperately seeking a flat for rent, TT$9,000"],
  ["need at the start of the text", "Need flat for rent in St Ann's, TT$9,000"],
  ["need before a number", "Need 2 bed flat for rent in St Ann's, TT$9,000"],
  ["need before to", "Needs to rent a flat in St Ann's, TT$9,000 for rent"],
  ["in search of", "In search of a flat for rent in St Ann's, TT$9,000"],
  ["any units for rent", "Hi all, any La Fontaine units for rent up to $20,000."],
  ["a line that opens with looking", "Flat for rent in St Ann's TT$9,000\nLooking for a quiet street"],
];

test("offerSignals is false for every request guard, even with a for-rent price", () => {
  for (const [label, text] of GUARDED) assert.equal(offerSignals(text), false, label);
});

test("a two-client post is not touched: a client's ask keeps it a request", () => {
  const text = "Two clients are looking for a 2 bed for rent in Maraval. TT$8,000 max. My client has a 3 bed to rent in Petit Valley for TT$12,000.";
  assert.equal(offerSignals(text), false);
  assert.equal(listingSignals(text), false);
  assert.equal(interpret(text).kind, "buyer_request");
  assert.equal(categoryOf(interpret(text), text).category, "rental_request");
});
