import assert from "node:assert/strict";
import { test } from "node:test";
import { interpret, listingSignals } from "../flow/periskope.ts";
import { MAX_SPLIT_PARTS, childMessageId, splitRequestParts } from "../flow/split-requests.ts";

// Invented posts, paraphrased in the shape of real WhatsApp copy. Every name is an invented client or a Trinidad area.

const read = (text: string) => interpret(text, []);
const split = (body: string) => splitRequestParts(body, read, listingSignals);

// ---- Positive fixtures ----

// North Hills is not in the built-in gazetteer, so the first heading uses Petit Valley (test data only).
const P1 = `RENTAL SEARCH — PETIT VALLEY ONLY

Seeking an apartment for immediate occupancy.

• Budget: TT$7,000–TT$7,500 per month
• Unfurnished or semi-furnished
• 2 or 3 bedrooms


RENTAL SEARCH — ST. JAMES

Seeking a house for family of 3

• Budget: TT$6,500 per month max
• Unfurnished
• 3 air-conditioned bedrooms
• 2 bathrooms
Please send details and photos of suitable available properties.`;

const P2 = `SEARCH
Looking for a 2 Bedrooms Goodwood Heights for rent
BUDGET $7000
Please send me options

SEARCH 2
Looking for a 2 bedroom for rent POS, WEST AREAS
BUDGET $7,000
Please send me options`;

// The region-only "WEST" in part 2 has no named area of its own, so the post as written is not split (see the test below).
// A heading alone ("Rental Request") does not read as a request to the parser, so part 1 gets a demand line (test data only).
const P3 = `Rental Request
Looking for a home to rent
8 k to 10k
North west
Vic keys /ridge wood /regents gardens/ Goodwood Heights

✅GATED
✅ 2 OR 3 bedroom
✅2 bathrooms
✅ Semi OR  Unfurnished

SALE SEARCH
2 M
WEST
✅Apartment  or townhouse
✅Pet friendly
✅3 bedrooms  or 2 bedrooms  with space or home office`;

// Same post with a named area in the sale part, so every part carries its own area.
// The parser reads a bare "WEST" line as no area at all, so the sale part is given a named area (test data only).
const P3_NAMED = P3.replace("2 M\nWEST\n", "2 M\nWestmoorings\n");

const P4 = `Good morning, we are still looking for a few properties:

1. one bedroom furnished or semi furnished in Maraval or nearby areas - ideal location would be Bergerac, McKenzie or Gittens apartments

2. purchase of a 3 bedroom tt$4.3m or less in the West, early Maraval, Cascade - can be a house or a townhouse or apartment.  must be pet friendly

Please send listings even if a little off brief`;

const P5 = `Good morning, here are my clients' needs:

1. Rental | Glencoe or Westmoorings
• 2 bedrooms
• Budget TT$8,000 per month

2. Rental | Westmoorings or Petit Valley
• 3 bedrooms
• Budget TT$10,000 per month

3. For Sale | In the West
• 3 bedrooms
• Budget TT$3.5M

4. Short-Term Rental | One Woodbrook Place
• 1 bedroom
• Budget TT$900 per night`;

const P6 = `📣Sale Search

Looking for a 2/3 bedroom Victoria Keys for sale Twr 1 or Twr 2 preferred with ocean/ Diego Martin views. Budget $2.5M

Looking for approximately 1-2 acres of commercial land in Cascade or Petit Valley. Budget $4M`;

// ---- Negative fixtures ----

const NEG_PREFERRED_LOCATIONS = `Looking for a 3 bedroom apartment for rent.

Preferred Locations:
• Maraval
• St. James
• Cascade

Budget TT$9,000 per month. Unfurnished.`;

const NEG_PROPERTY_SEARCH_REQUEST = `PROPERTY SEARCH REQUEST

Requirements:
• 3 bedrooms
• Gated community in North Hills
• Air-conditioned

Budget: TT$7,500 per month`;

const NEG_NUMBERED_REQUIREMENTS = `Requirements for my client:
1: Central from Cunupia to Freeport
2: Must be gated
3: Pet friendly
4: $2M`;

const NEG_SINGLE_OR_AREAS = "Looking for a 3 bed in Maraval or St. Ann's, budget 3M";

const NEG_NUMBERED_LISTINGS = `Fresh listings this week:

1. 3 bed Maraval $2.5M for sale
2. 2 bed Cascade $1.9M for sale`;

const NEG_IDENTICAL = `Looking for a 2 bedroom apartment in Maraval, budget TT$6,000 per month.

Looking for a 2 bedroom apartment in Maraval, budget TT$6,000 per month.`;

const NEG_NINE_HEADINGS = Array.from({ length: 9 }, (_, i) => `SEARCH ${i + 1}\nLooking for a 2 bedroom in Maraval\nBUDGET $7000`).join("\n\n");

const NEG_ONE_HEADING = `RENTAL SEARCH — ST. JAMES

Seeking a house for family of 3

• Budget: TT$6,500 per month max
• Unfurnished
• 3 air-conditioned bedrooms
• 2 bathrooms`;

const NEG_TWO_REQUIRES_BLOCKS = `Looking for a 3 bedroom in Westmoorings for a client.

Requirements:
• Gated
• Pet friendly

Requirements (second client's list, same person):
• Garden
• Parking

Budget TT$12,000 per month.`;

// ---- Tests ----

test("P1: two RENTAL SEARCH headings give two parts, each with its own place only", () => {
  const parts = split(P1);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /petit valley/i);
  assert.doesNotMatch(parts[0].text, /st\. james/i);
  assert.match(parts[1].text, /st\. james/i);
  assert.doesNotMatch(parts[1].text, /petit valley/i);
  assert.deepEqual(parts.map((p) => p.index), [1, 2]);
});

test("P2: SEARCH / SEARCH 2 headings give two parts", () => {
  const parts = split(P2);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /Goodwood Heights/);
  assert.match(parts[1].text, /POS/);
});

test("P3: Rental Request and SALE SEARCH give two parts when the sale part names its area", () => {
  const parts = split(P3_NAMED);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /Goodwood Heights/);
  assert.match(parts[1].text, /Westmoorings/);
  assert.doesNotMatch(parts[1].text, /Goodwood/);
});

test("P3 with a bare WEST sale part (no area of its own): the post is not split", () => {
  assert.equal(split(P3), null);
});

test("a part with no area of its own makes the whole post unsplit", () => {
  const body = [
    "RENTAL SEARCH — MARAVAL",
    "Seeking an apartment for a couple.",
    "• Budget: TT$6,000 per month",
    "• 2 bedrooms",
    "",
    "RENTAL SEARCH",
    "Seeking a townhouse for a single professional.",
    "• Budget: TT$9,000 per month",
    "• 1 bedroom",
  ].join("\n");
  assert.equal(split(body), null);
});

test("P4: numbered items split, the closing line stays out of part 2, the preamble is prepended to both", () => {
  const parts = split(P4);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  const preamble = "Good morning, we are still looking for a few properties:";
  assert.ok(parts[0].text.startsWith(preamble));
  assert.ok(parts[1].text.startsWith(preamble));
  assert.match(parts[0].text, /Maraval/);
  assert.match(parts[1].text, /Cascade/);
  assert.doesNotMatch(parts[1].text, /Please send listings/);
  assert.doesNotMatch(parts[0].text, /Cascade/);
});

test("P5 as written: four numbered items with bullets is null", () => {
  // Reported result of the current parser: item 1 ("Rental | Glencoe or Westmoorings") reads as kind other, and
  // item 3 ("For Sale | In the West") reads as a supply listing (cobroke_listing), so the post is not split.
  assert.equal(split(P5), null);
});

test("P6: blank-line separated openers give two parts, each prefixed with the preamble", () => {
  const parts = split(P6);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].text.startsWith("📣Sale Search"));
  assert.ok(parts[1].text.startsWith("📣Sale Search"));
  assert.match(parts[0].text, /Victoria Key/);
  assert.match(parts[1].text, /Cascade/);
  assert.doesNotMatch(parts[1].text, /Victoria Key/);
});

test("three headings give three parts with indexes 1, 2 and 3", () => {
  const body = [
    "RENTAL SEARCH — MARAVAL",
    "Seeking an apartment for a couple.",
    "• Budget: TT$6,000 per month",
    "• 2 bedrooms",
    "",
    "RENTAL SEARCH — WESTMOORINGS",
    "Seeking a house for a family.",
    "• Budget: TT$9,000 per month",
    "• 3 bedrooms",
    "",
    "RENTAL SEARCH — PETIT VALLEY",
    "Seeking a townhouse for a single professional.",
    "• Budget: TT$5,500 per month",
    "• 1 bedroom",
  ].join("\n");
  const parts = split(body);
  assert.ok(parts);
  assert.deepEqual(parts.map((p) => p.index), [1, 2, 3]);
  assert.match(parts[0].text, /maraval/i);
  assert.match(parts[1].text, /westmoorings/i);
  assert.match(parts[2].text, /petit valley/i);
  assert.doesNotMatch(parts[0].text, /westmoorings|petit valley/i);
});

test("the same body twice gives deep-equal output", () => {
  assert.deepEqual(split(P1), split(P1));
  assert.deepEqual(split(P4), split(P4));
});

test("childMessageId is stable for the same parent and index, and distinct per index", () => {
  assert.equal(childMessageId("wamid.ABC", 2), childMessageId("wamid.ABC", 2));
  assert.equal(childMessageId("wamid.ABC", 2), "wamid.ABC#r2");
  assert.notEqual(childMessageId("wamid.ABC", 1), childMessageId("wamid.ABC", 2));
  assert.notEqual(childMessageId("wamid.ABC", 1), childMessageId("wamid.XYZ", 1));
});

test("parts never contain the other part's place name", () => {
  const parts = split(P1);
  assert.ok(parts);
  assert.doesNotMatch(parts[0].text, /st\. james/i);
  assert.doesNotMatch(parts[1].text, /petit valley/i);
});

test("MAX_SPLIT_PARTS is 8", () => {
  assert.equal(MAX_SPLIT_PARTS, 8);
});

// ---- Pre-checks and negatives ----

test("empty string, a one-liner and text with no newline are null", () => {
  assert.equal(split(""), null);
  assert.equal(split("Looking for a 3 bed in Maraval, budget TT$9,000 per month, unfurnished, please."), null);
  assert.equal(split("RENTAL SEARCH — ST. JAMES Seeking a house for family of 3 budget TT$6,500 per month max unfurnished"), null);
});

test("a short body (under 60 chars) with two lines is null before any parsing", () => {
  assert.equal(split("SEARCH\nSEARCH 2\nBUDGET $7000"), null);
});

test("a single request with a Preferred Locations bullet list and one budget is null", () => {
  assert.equal(split(NEG_PREFERRED_LOCATIONS), null);
});

test("a PROPERTY SEARCH REQUEST with a Requirements section and one budget is null", () => {
  assert.equal(split(NEG_PROPERTY_SEARCH_REQUEST), null);
});

test("a numbered list of requirements for one client is null", () => {
  assert.equal(split(NEG_NUMBERED_REQUIREMENTS), null);
});

test("a single request listing several areas is null", () => {
  assert.equal(split(NEG_SINGLE_OR_AREAS), null);
});

test("a numbered list of listings (an agent offering properties) is null", () => {
  assert.equal(split(NEG_NUMBERED_LISTINGS), null);
});

test("two identical paragraphs are null", () => {
  assert.equal(split(NEG_IDENTICAL), null);
});

test("a post with nine headings is null (more than MAX_SPLIT_PARTS)", () => {
  assert.equal(split(NEG_NINE_HEADINGS), null);
});

test("a post with one heading only is null", () => {
  assert.equal(split(NEG_ONE_HEADING), null);
});

test("a single request with two Requirements: blocks is null", () => {
  assert.equal(split(NEG_TWO_REQUIRES_BLOCKS), null);
});

// ---- Shared budget in a trailing paragraph ----

// Invented client needs. The budget is stated once, after the list, and belongs to the whole post (test data only).
const SHARED_BUDGET_NUMBERED = `Looking for these two:
1. 3 bed Maraval
2. 3 bed Cascade

Budget 3M for either`;

// The same post with the budget inside item 2's own paragraph, on the line under it (no blank line).
const BUDGET_IN_ITEM_TWO = `Looking for these two:
1. 3 bed Maraval
2. 3 bed Cascade
Budget 3M`;

const SHARED_BUDGET_OPENERS = `Looking for a 3 bed in Maraval.

Looking for a 3 bed in Cascade.

Budget 3M for either`;

test("a shared budget stated once after a numbered list, not in the last item, is null (not glued to the last part)", () => {
  assert.equal(split(SHARED_BUDGET_NUMBERED), null);
});

test("the same numbered post with the budget inside item 2's own paragraph still splits", () => {
  const parts = split(BUDGET_IN_ITEM_TWO);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /Maraval/);
  assert.doesNotMatch(parts[0].text, /Cascade/);
  assert.match(parts[1].text, /Cascade/);
  assert.match(parts[1].text, /Budget 3M/);
});

test("a numbered post whose closing line is 'Please send listings' still splits, and the closing line is dropped", () => {
  const parts = split(`${BUDGET_IN_ITEM_TWO}\n\nPlease send listings`);
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.doesNotMatch(parts[1].text, /Please send listings/);
  assert.match(parts[1].text, /Budget 3M/);
});

test("a shared budget after the last opener paragraph is null, the same as the numbered case", () => {
  assert.equal(split(SHARED_BUDGET_OPENERS), null);
});
