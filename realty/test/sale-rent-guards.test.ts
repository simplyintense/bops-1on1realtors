import assert from "node:assert/strict";
/// <reference path="../node/node-sqlite.d.ts" />
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { findAreas } from "../extract.ts";
import { askOf, looksLikeAdvert } from "../flow/automatch.ts";
import { applyKnownTerms, isBareTypeWord, type KnownTerm } from "../flow/knowledge.ts";
import { liveRequestOf } from "../flow/live-match.ts";
import { categoryOf, interpret, listingSignals, readsAsShortStay } from "../flow/periskope.ts";
import { SEARCH_DB, SearchInputError, SearchStore, syncFromJsonl, withSearchStore } from "../node/search-store.ts";

// The real WhatsApp texts behind the 1 Dec 2026 Auto-Match replies (no names or numbers in either).
const PER_NIGHT_ASK = "Looking for any night 3 bedroom apartments/ houses in the west/ Maraval/ moka \n\nUS$300 per night \n\nDec 20-28th";
const GOPAUL_AD = `🏢 *INCOME-GENERATING APARTMENT BUILDING FOR SALE* 
| 
*GOPAUL LANDS*

💰 *TT$3.5M Negotiable*
💵 Current Rental *Income: TT$20,000/month*

An excellent opportunity for an investor looking to acquire an established income-generating residential property in Gopaul Lands.

The building comprises four spacious 3-bedroom apartments, offering immediate rental income with the potential to further maximize returns over time.

PROPERTY HIGHLIGHTS

 • 4 self-contained apartments

• 3 bedrooms per unit

• Current combined rental income of
 TT$20,000/month

• Approx. TT$240,000 annual rental income

• Multi-unit investment property

• Existing income stream

• *Asking TT$3.5M Negotiable*`;
// The same ad was posted twice by two senders; the second copy keeps the trailing space the app adds.
const GOPAUL_AD_COPIES = [GOPAUL_AD, `${GOPAUL_AD} `];

// What Chrystalle's "apartments" term (San Fernando, South Park Residences, sale) did before the guard.
const APARTMENTS_TERM: KnownTerm = { term: "apartments", area: "San Fernando", development: "South Park Residences", type: "apartment", listingType: "sale" };

const storedAsk = (over: Record<string, unknown>) => ({ id: "x", area: "Maraval", development: null, beds: 3, price: null, currency: null, type: "apartment", listingType: "sale", lastSentAt: "2026-11-13T19:27:27.000Z", ...over });

test("the Maraval per-night ask is a short let, with or without the old 'apartments' term, and it never becomes an Auto-Match ask", () => {
  for (const terms of [[], [APARTMENTS_TERM], [{ ...APARTMENTS_TERM, area: null, development: null }]]) {
    const i = interpret(PER_NIGHT_ASK, terms);
    assert.equal(i.kind, "buyer_request");
    assert.equal(i.facts.listingType, "shortlet");
    assert.equal(i.facts.intent, "rent");
    assert.equal(i.facts.budget, null, "US$300 a night is a rate, not a budget");
    assert.equal(i.facts.area, "Maraval");
    assert.equal(categoryOf(i, PER_NIGHT_ASK).category, "rental_request");
    assert.equal(liveRequestOf(i.facts).intent, null, "no live match against long-term sale or rent listings");
  }
  assert.equal(askOf(storedAsk({ listingType: "shortlet", originalText: PER_NIGHT_ASK })), null);
});

test("short-stay wording: per night, nightly, any night, night counts and a date span of a month or less", () => {
  for (const s of ["US$300 per night", "$150 a night", "nightly rate", "any night, 2 bed", "10 nights in December", "Dec 20-28th", "December 13th–23rd, 2026", "Dec 28 to Jan 4"]) assert.equal(readsAsShortStay(s), true, s);
  for (const s of ["3 bed in Maraval, budget TT$2.5m", "2 bed in Westmoorings from Dec 1 to Jan 31", "Looking for a 3 bed apartment, 1 year lease", "Night shift workers welcome", "Open house Dec 12-13th, 3 bed townhouse for sale", "3-4 bedrooms, TT$9,000", "Sold with appliances. Nightly security (7:00 PM – 5:00 AM). HOA $950/month", "Ideal for investment - potential earnings of $3K per night.", "3 bed townhouse for sale, rents at $200 a night"]) assert.equal(readsAsShortStay(s), false, s);
});

test("the Gopaul Lands FOR SALE ad, in both copies, is a seller post: listing signals win over 'looking to acquire'", () => {
  for (const text of GOPAUL_AD_COPIES) {
    assert.equal(listingSignals(text), true, "the asterisk-wrapped FOR SALE headline and the Asking line are listing signals");
    assert.equal(looksLikeAdvert(text), true, "'investor looking to acquire' is the advert's pitch, not a request");
    const i = interpret(text);
    assert.equal(i.kind, "cobroke_listing");
    assert.equal(categoryOf(i, text).category, "listing_for_sale");
    assert.equal(i.facts.area, "San Fernando", "Gopaul Lands is a San Fernando place");
    assert.equal(i.facts.budget?.max, 3_500_000);
    // Even a row stored as a demand (before the parser fix) is not an ask: it can't reach demand-to-listing matching.
    assert.equal(askOf(storedAsk({ area: "San Fernando", price: 3_500_000, currency: "TTD", originalText: text })), null);
  }
});

test("each listing signal alone beats the demand words, and a real request still reads as a request", () => {
  assert.equal(listingSignals("*3 BED TOWNHOUSE FOR SALE*\n| \nMaraval\nTT$2.5M"), true);
  assert.equal(listingSignals("Looking for a buyer?\n\nBeautiful 3 bed in Maraval. Asking TT$2.5M"), true);
  assert.equal(listingSignals("Looking for a buyer?\n\nBeautiful 3 bed in Maraval. Asking US$350,000"), true);
  assert.equal(looksLikeAdvert("Client looking to buy a 3 bed apartment in Maraval, budget TT$2.5m"), false);
  assert.equal(looksLikeAdvert("Looking for a 3 bed house for sale in Westmoorings, TT$4m"), false);
  assert.equal(interpret("Client looking for a 3 bed apartment in Maraval, budget TT$2.5m").kind, "buyer_request");
  assert.equal(findAreas("Gopaul Lands").join(), "San Fernando");
  assert.equal(findAreas("2 bed in gopaul lands, San Fernando").join(), "San Fernando");
});

test("bare type and deal words (apartments, house, sale, rent, townhouse…) cannot set a place, a development or sale/rent", () => {
  for (const w of ["apartments", "Apartment", "houses", "house", "sale", "rent", "townhouse", "townhouses", "condo", "rentals", "properties"]) assert.equal(isBareTypeWord(w), true, w);
  for (const w of ["to let", "for sale", "apartments in maraval", "south park", "savannah mews", "flagstaff", null, ""]) assert.equal(isBareTypeWord(w), false, String(w));
  const root = mkdtempSync(join(tmpdir(), "bare-words-"));
  writeFileSync(join(root, "supply.jsonl"), "", { mode: 0o600 });
  writeFileSync(join(root, "demand.jsonl"), "", { mode: 0o600 });
  withSearchStore(root, (s) => {
    for (const bad of [{ area: "San Fernando" }, { development: "South Park Residences" }, { listingType: "sale" }, { listingType: "rent" }]) {
      assert.throws(() => s.learnTerm({ answer: "x", term: "apartments", ...bad }, "test"), SearchInputError, JSON.stringify(bad));
    }
    assert.throws(() => s.learnTerm({ answer: "x", term: "sale", listingType: "sale" }, "test"), SearchInputError);
    assert.equal(s.learnTerm({ answer: "x", term: "apartments", type: "apartment" }, "test").saved, "alias", "a bare word may still name a type");
    assert.equal(s.learnTerm({ answer: "x", term: "to let", listingType: "rent" }, "test").saved, "rule", "a phrase may set sale or rent");
  });
});

test("a bare-word term stored before the guard is neutralised on read: it keeps its type but sets no place or sale/rent", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-apartments-"));
  writeFileSync(join(root, "supply.jsonl"), "", { mode: 0o600 });
  writeFileSync(join(root, "demand.jsonl"), "", { mode: 0o600 });
  syncFromJsonl(root);
  const raw = new DatabaseSync(join(root, SEARCH_DB));
  raw.prepare("INSERT INTO knowledge (kind, term, area, development, type, listing_type, note, source, taught_by, taught_at) VALUES ('alias', 'apartments', 'San Fernando', 'South Park Residences', 'apartment', 'sale', 'Apartments for sale', 'taught', 'test', ?)").run("2026-12-01T18:55:39.716Z");
  raw.close();
  const store = SearchStore.open(root);
  try {
    const terms = store.knownTerms();
    assert.deepEqual(terms.find((t) => t.term === "apartments"), { term: "apartments", area: null, development: null, type: "apartment", listingType: null });
    const filled = applyKnownTerms({ area: null, development: null, type: null, listingType: null }, "3 bedroom apartments in the west", terms);
    assert.deepEqual(filled, { area: null, development: null, type: "apartment", listingType: null });
    assert.equal(interpret(GOPAUL_AD, terms).facts.listingType, null, "the bare word adds no sale or rent; the ad is filed as a sale listing by its own words");
  } finally {
    store.close();
  }
});
