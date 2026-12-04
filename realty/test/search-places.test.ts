import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentSearch, agentSnapshot, WHATSAPP_ONLY_REASON, type AgentRequest, type Env } from "../node/agent-search.ts";
import { SearchInputError, searchInputFrom, withSearchStore, type SearchInput } from "../node/search-store.ts";
import { readAreaFilter } from "../node/search-places.ts";
import { searchPlaceDirectory } from "../node/crm-shared.ts";
import { areaPlaceFilter, rowPlaceOf } from "../flow/search-places.ts";
import { buildPlaceLocationOptions, PlaceIndex, resolveSearchPlaceIds, valueInPlace, type PlaceRow } from "../flow/place-index.ts";
import { LiveCrmSource } from "../flow/live-crm.ts";
import { furnishedCodeOf, ftsPhrases, parseFeature, parseLotUnit } from "../flow/search-filters.ts";
import { Crm } from "../crm.ts";
import type { DeskResult } from "../flow/market-desk.ts";

// Invented data only: made-up agents, 555-style numbers, invented listings. Place names are the places the CRM list holds.
const SENDER = "+18685550101";
const TOKEN = "test-token-not-a-secret-0123456789";
const ENV: Env = { BOPS_MCP_TOKEN: TOKEN };
globalThis.fetch = (async () => {
  throw new Error("network is not allowed in tests");
}) as typeof fetch;

/* ---------------- the place list (invented shape, the CRM's place names) ---------------- */

const U = (slug: string, name: string): PlaceRow => ({ id: slug, slug, name, kind: "umbrella", umbrella_slug: slug, parent_id: null });
/** A place; `parent` is the place it sits under (null: a top-level hub, as the CRM stores a city). */
const P = (slug: string, name: string, umbrella: string, parent: string | null = null): PlaceRow => ({ id: slug, slug, name, kind: "place", umbrella_slug: umbrella, parent_id: parent });
const PLACES: PlaceRow[] = [
  U("north-west", "North West"),
  U("tobago", "Tobago"),
  P("port-of-spain", "Port of Spain", "north-west"),
  P("maraval", "Maraval", "north-west", "port-of-spain"),
  P("moka", "Moka", "north-west", "maraval"),
  P("westmoorings", "Westmoorings", "north-west"),
  P("scarborough", "Scarborough", "tobago"),
];
const ALIASES = [
  { place_id: "port-of-spain", alias_norm: "pos" },
  { place_id: "moka", alias_norm: "moka maraval" },
];
const DIR = new PlaceIndex(PLACES, ALIASES);

/* ---------------- the WhatsApp rows (supply), one letter each ---------------- */

type Fixture = { id: string; area: string; type: string; propertyClass?: string; price: number; beds: number | null; text: string; floor?: [number | null, number | null]; lot?: [number | null, number | null] };
const FIXTURES: Fixture[] = [
  { id: "A", area: "Maraval", type: "house", price: 2_000_000, beds: 3, text: "Invented HAWK listing: house with pool and gym, fully furnished.", floor: [2000, 2000], lot: [43560, 43560] },
  { id: "B", area: "Moka", type: "apartment", price: 1_500_000, beds: 2, text: "Invented apartment listing with pool, fully furnished and equipped.", floor: [900, null] },
  { id: "C", area: "Port of Spain", type: "commercial", propertyClass: "commercial", price: 3_000_000, beds: null, text: "Invented office building listing with parking, unfurnished.", floor: [5000, 5000], lot: [87120, 87120] },
  { id: "D", area: "Westmoorings", type: "land", price: 800_000, beds: null, text: "Invented farm land listing with crops.", lot: [217800, 217800] },
  { id: "E", area: "Scarborough", type: "house", price: 1_200_000, beds: 4, text: "Invented house listing with security and a gated compound, semi-furnished.", floor: [1500, 1500] },
  { id: "F", area: "Maraval", type: "commercial", propertyClass: "commercial", price: 4_000_000, beds: null, text: "Invented warehouse listing, cctv, industrial yard.", floor: [12000, 12000], lot: [90000, 90000] },
  { id: "G", area: "Maraval", type: "apartment", price: 2_500_000, beds: 1, text: "Invented apartment listing, furnishing flexible." },
];

function supplyRow(f: Fixture, day: number): Record<string, unknown> {
  return {
    messageId: `msg-${f.id}`,
    chatId: "invented-chat-0001@g.us",
    groupName: "Invented Group",
    sentAt: `2026-11-${String(10 + day).padStart(2, "0")}T12:00:00.000Z`,
    category: "listing_for_sale",
    senderPhone: SENDER,
    senderName: "Test Agent",
    firm: "Test Realty",
    area: f.area,
    development: null,
    price: f.price,
    currency: "TTD",
    beds: f.beds,
    baths: 2,
    type: f.type,
    listingType: "sale",
    intent: "buy",
    propertyClass: f.propertyClass ?? "sale",
    notes: null,
    originalText: f.text,
    set: "supply",
    floorSqftMin: f.floor?.[0] ?? null,
    floorSqftMax: f.floor?.[1] ?? null,
    lotSqftMin: f.lot?.[0] ?? null,
    lotSqftMax: f.lot?.[1] ?? null,
  };
}

/** One more invented row with its own area text (the untagged and tagged cases below). */
function row(id: string, area: string, day: number): Record<string, unknown> {
  return supplyRow({ id, area, type: "house", price: 1_000_000, beds: 2, text: "Invented house listing." }, day);
}
const WITH = (...extra: Record<string, unknown>[]) => [...FIXTURES.map((f, i) => supplyRow(f, i)), ...extra];

function world(rows: Record<string, unknown>[] = FIXTURES.map((f, i) => supplyRow(f, i))): string {
  const root = mkdtempSync(join(tmpdir(), "search-places-"));
  writeFileSync(join(root, "supply.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  writeFileSync(join(root, "demand.jsonl"), "", { mode: 0o600 });
  return root;
}

/** The letters of the matched rows, sorted: "A" for msg-A. */
function letters(root: string, q: Record<string, string> = {}, dir: PlaceIndex | null = null): string[] {
  return withSearchStore(root, (store) => {
    const read = readAreaFilter(store, { ...searchInputFrom(q), kind: "supply" }, dir);
    return store.search({ ...read.input, kind: "supply", limit: 100 }).rows.map((r) => r.messageIds[0].replace("msg-", "")).sort();
  });
}

const req = (query = "", extra: Partial<AgentRequest> = {}): AgentRequest => ({ authorization: `Bearer ${TOKEN}`, params: new URLSearchParams(query), ...extra });

/* ---------------- the CRM's place rules (pure) ---------------- */

const scopeIds = (p: PlaceRow | undefined) => DIR.searchScope(p!).map((x) => x.id).sort();

test("searchScope: a place takes itself and every place under it by parent_id; a leaf takes only itself", () => {
  assert.deepEqual(scopeIds(DIR.get("port-of-spain")), ["maraval", "moka", "port-of-spain"]);
  assert.deepEqual(scopeIds(DIR.get("maraval")), ["maraval", "moka"]);
  assert.deepEqual(scopeIds(DIR.get("moka")), ["moka"]);
});

test("searchScope: an umbrella takes every member and their descendants; a non-umbrella parent does NOT take its umbrella's other places", () => {
  assert.deepEqual(scopeIds(DIR.get("tobago")), ["scarborough", "tobago"], "Tobago takes its member");
  assert.deepEqual(scopeIds(DIR.get("north-west")), ["maraval", "moka", "north-west", "port-of-spain", "westmoorings"]);
  assert.deepEqual(scopeIds(DIR.get("maraval")), ["maraval", "moka"], "Westmoorings is in North West, not under Maraval");
  assert.equal(scopeIds(DIR.get("port-of-spain")).includes("westmoorings"), false);
});

test("resolve: a whole name or alias in any case; POS is an alias; a name not on the list resolves to nothing", () => {
  assert.equal(DIR.resolve("POS")?.name, "Port of Spain");
  assert.equal(DIR.resolve("pos")?.name, "Port of Spain");
  assert.equal(DIR.resolve("Moka Maraval")?.name, "Moka", "an alias is a whole value too");
  assert.equal(DIR.resolve("Tobago")?.kind, "umbrella");
  assert.equal(DIR.resolve("Nowhere Town"), undefined);
});

test("exact ask only: 'Port of Spain area' is not a place, so it runs the old text search, and 'Port of Spain' takes the place", () => {
  assert.equal(DIR.resolve("Port of Spain area"), undefined, "no 'area' suffix trimming");
  assert.equal(DIR.resolve("Port of Spain, Trinidad"), undefined, "no first-part-before-comma");
  assert.equal(resolveSearchPlaceIds(DIR, "Port of Spain area"), null);
  assert.deepEqual(areaPlaceFilter(DIR, "Port of Spain area", ["Port of Spain"]), { place: null, values: [] });
  const root = world(WITH(row("Z", "Port of Spain area", 7)));
  assert.deepEqual(letters(root, { area: "Port of Spain area" }, DIR), ["Z"], "the old LIKE: only the row whose text has the phrase");
  assert.deepEqual(letters(root, { area: "Port of Spain" }, DIR), ["A", "B", "C", "F", "G", "Z"], "the place and the places inside it");
});

test("areaPlaceFilter: a place takes the stored values inside it (itself, its places and their descendants), not the rest", () => {
  const stored = ["Maraval", "Moka", "Port of Spain", "Westmoorings", "Scarborough", "Nowhere Town"];
  const pos = areaPlaceFilter(DIR, "POS", stored);
  assert.deepEqual(pos.place, { name: "Port of Spain", kind: "place", region: "North West" });
  assert.deepEqual(pos.values, ["Maraval", "Moka", "Port of Spain"]);

  const tobago = areaPlaceFilter(DIR, "Tobago", stored);
  assert.deepEqual(tobago.place, { name: "Tobago", kind: "umbrella", region: "Tobago" });
  assert.deepEqual(tobago.values, ["Scarborough"], "an umbrella holds every place in it");
});

test("areaPlaceFilter: an area that names no place, or no index, gives no place and no values (the text search runs)", () => {
  assert.deepEqual(areaPlaceFilter(DIR, "Nowhere Town", ["Maraval"]), { place: null, values: [] });
  assert.deepEqual(areaPlaceFilter(DIR, "   ", ["Maraval"]), { place: null, values: [] });
  assert.deepEqual(areaPlaceFilter(null, "POS", ["Maraval"]), { place: null, values: [] });
});

test("untagged stored value (it names no place): it matches the asked place by its text", () => {
  const root = world(WITH(row("Z", "Tobago Bay Lodge", 7)));
  assert.deepEqual(areaPlaceFilter(DIR, "Tobago", ["Tobago Bay Lodge"]).values, ["Tobago Bay Lodge"]);
  assert.deepEqual(letters(root, { area: "Tobago" }, DIR), ["E", "Z"], "Tobago's member, and the untagged text that says Tobago");
});

test("tagged stored value outside the scope is never matched by its text", () => {
  const root = world(WITH(row("Y", "Maraval Tobago Road", 7)));
  assert.deepEqual(areaPlaceFilter(DIR, "Tobago", ["Maraval Tobago Road"]).values, [], "Maraval names it; Maraval is not in Tobago");
  assert.deepEqual(letters(root, { area: "Tobago" }, DIR), ["E"], "the word Tobago in it does not count");
  assert.deepEqual(letters(root, { area: "Maraval" }, DIR), ["A", "B", "F", "G", "Y"], "but it is a Maraval row");
});

test("an untagged value matches a short ask only as whole words: POS is not inside 'Exposure Hill'", () => {
  const root = world(WITH(row("X", "Exposure Hill", 7)));
  assert.equal(valueInPlace([], "Exposure Hill", new Set(["port-of-spain"]), "POS"), false, "pos is inside exposure, not a word of it");
  assert.equal(valueInPlace([], "Old POS Road", new Set(["port-of-spain"]), "POS"), true, "pos as a whole word");
  assert.deepEqual(areaPlaceFilter(DIR, "POS", ["Exposure Hill"]).values, []);
  assert.deepEqual(letters(root, { area: "POS" }, DIR), ["A", "B", "C", "F", "G"], "X is not a POS row");
});

test("rowPlaceOf: the area's place, else the development's, else the match area's; the region with it", () => {
  assert.deepEqual(rowPlaceOf(DIR, { area: "Moka", development: null }), { place: "Moka", region: "North West" });
  assert.deepEqual(rowPlaceOf(DIR, { area: null, development: "Scarborough" }), { place: "Scarborough", region: "Tobago" });
  assert.deepEqual(rowPlaceOf(DIR, { area: "Unknown Bit", development: null, matchArea: "POS" }), { place: "Port of Spain", region: "North West" });
  assert.deepEqual(rowPlaceOf(DIR, { area: "Unknown Bit", development: null }), { place: null, region: null });
  assert.deepEqual(rowPlaceOf(null, { area: "Moka", development: null }), { place: null, region: null });
});

/* ---------------- place expansion in the search ---------------- */

test("an area that names a place finds the rows in it and inside it: POS takes Maraval, Moka and Port of Spain", () => {
  const root = world();
  assert.deepEqual(letters(root, { area: "POS" }, DIR), ["A", "B", "C", "F", "G"]);
  assert.deepEqual(letters(root, { area: "Maraval" }, DIR), ["A", "B", "F", "G"], "Moka sits inside Maraval");
  assert.deepEqual(letters(root, { area: "Tobago" }, DIR), ["E"], "the umbrella takes its places");
  assert.deepEqual(letters(root, { area: "Westmoorings" }, DIR), ["D"]);
});

test("with no index, or an area that names no place, the old text search runs unchanged", () => {
  const root = world();
  assert.deepEqual(letters(root, { area: "Maraval" }, null), ["A", "F", "G"], "text: Moka is not 'Maraval' as typed");
  assert.deepEqual(letters(root, { area: "POS" }, null), [], "text: POS matches nothing");
  assert.deepEqual(letters(root, { area: "Nowhere Town" }, DIR), [], "an unknown place: text, nothing");
});

test("readAreaFilter: the place and its values only when the area names one; the input is otherwise untouched", () => {
  const root = world();
  withSearchStore(root, (store) => {
    const hit = readAreaFilter(store, { kind: "supply", area: "POS" }, DIR);
    assert.equal(hit.place?.name, "Port of Spain");
    assert.deepEqual(hit.input.areaValues, ["Maraval", "Moka", "Port of Spain"]);
    const miss = readAreaFilter(store, { kind: "supply", area: "Nowhere Town" }, DIR);
    assert.equal(miss.place, null);
    assert.equal(miss.input.areaValues, undefined);
    assert.deepEqual(store.areaValues("supply").sort(), ["Maraval", "Moka", "Port of Spain", "Scarborough", "Westmoorings"].sort());
  });
});

test("the Area suggestions: umbrellas, then hubs, then neighbourhoods; only places with a stored value in their scope", () => {
  const labels = (values: string[]) => buildPlaceLocationOptions(DIR, values).map((o) => o.label);
  // Maraval is a hub (Moka sits under it) and also a neighbourhood (it sits under Port of Spain), so it is listed twice, as the CRM does.
  assert.deepEqual(labels(["Maraval", "Moka", "Port of Spain", "Westmoorings", "Scarborough", "Tobago Bay Lodge"]), [
    "North West",
    "Tobago",
    "Maraval, North West",
    "Port of Spain, North West",
    "Scarborough, Tobago",
    "Westmoorings, North West",
    "Maraval, Port of Spain, North West",
    "Moka, Maraval, North West",
  ]);
  const few = buildPlaceLocationOptions(DIR, ["Moka"]);
  assert.deepEqual(few.map((o) => o.label), ["North West", "Maraval, North West", "Port of Spain, North West", "Maraval, Port of Spain, North West", "Moka, Maraval, North West"], "Tobago and the empty places are left out");
  assert.deepEqual(few.map((o) => o.value), ["North West", "Maraval", "Port of Spain", "Maraval", "Moka"], "the value is the place name");
  assert.deepEqual(few.map((o) => o.kind), ["umbrella", "hub", "hub", "neighbourhood", "neighbourhood"]);
});

/* ---------------- the new filters ---------------- */

test("style: house, apartment-townhouse and land by type; commercial styles need the commercial type and the word in the post", () => {
  const root = world();
  assert.deepEqual(letters(root, { style: "house" }), ["A", "E"]);
  assert.deepEqual(letters(root, { style: "apartment-townhouse" }), ["B", "G"]);
  assert.deepEqual(letters(root, { style: "land" }), ["D"]);
  assert.deepEqual(letters(root, { style: "office-building" }), ["C"], "commercial and 'office building' in the post");
  assert.deepEqual(letters(root, { style: "warehouse" }), ["F"], "commercial and 'industrial' in the post");
  assert.deepEqual(letters(root, { style: "venue" }), [], "no venue words anywhere");
});

test("style: an invalid value is a SearchInputError that lists the allowed styles; snake_case and camelCase read alike", () => {
  assert.throws(
    () => searchInputFrom(new URLSearchParams("style=bungalow")),
    (e: unknown) => e instanceof SearchInputError && /apartment-townhouse, house, land/.test((e as Error).message),
  );
  assert.equal(searchInputFrom(new URLSearchParams("style=office-building")).style, "office-building");
});

test("usage: residential by type, commercial by type or property class, agricultural is land and the farm words", () => {
  const root = world();
  assert.deepEqual(letters(root, { usage: "residential" }), ["A", "B", "E", "G"]);
  assert.deepEqual(letters(root, { usage: "commercial" }), ["C", "F"]);
  assert.deepEqual(letters(root, { usage: "agricultural" }), ["D"], "land with 'farm' and 'crops' in the post");
  assert.throws(() => searchInputFrom(new URLSearchParams("usage=industrial")), SearchInputError);
});

test("features: a text match on the post; several features must ALL be there; labels with spaces are accepted", () => {
  const root = world();
  assert.deepEqual(letters(root, { features: "pool" }), ["A", "B"]);
  assert.deepEqual(letters(root, { features: "pool,gym" }), ["A"], "B has a pool but no gym");
  assert.deepEqual(letters(root, { features: "pool, gym" }), ["A"], "a space after the comma is fine");
  assert.deepEqual(letters(root, { features: "gated compound" }), ["E"], "a label with a space is the code gated_compound");
  assert.throws(
    () => searchInputFrom(new URLSearchParams("features=pool,laundry")),
    (e: unknown) => e instanceof SearchInputError && /laundry/.test((e as Error).message) && /pet_friendly/.test((e as Error).message),
  );
});

test("features: repeated and comma-separated values both read; a repeat is kept once", () => {
  assert.deepEqual(searchInputFrom(new URLSearchParams("features=pool&features=gym,pool")).features, ["pool", "gym"]);
  assert.deepEqual(searchInputFrom({ features: ["Pool, Gym"] }).features, ["pool", "gym"]);
  assert.equal(parseFeature("Parking Spaces"), "parking_spaces");
});

test("furnishedStatus: exact codes from the post's wording (FF is not FFE); flexible wording matches no code", () => {
  const root = world();
  assert.deepEqual(letters(root, { furnishedStatus: "FF" }), ["A"]);
  assert.deepEqual(letters(root, { furnished_status: "ffe" }), ["B"], "FFE is its own code, lower-case accepted");
  assert.deepEqual(letters(root, { furnishedStatus: "SF" }), ["E"]);
  assert.deepEqual(letters(root, { furnishedStatus: "UF" }), ["C"]);
  assert.equal(furnishedCodeOf(null, "Invented apartment, furnishing flexible."), null, "flexible is no code");
  assert.throws(() => searchInputFrom(new URLSearchParams("furnishedStatus=flexible")), SearchInputError);
});

test("floor size: a known floor outside the bound is left out; a row with no floor is kept and flagged size unconfirmed", () => {
  const root = world();
  assert.deepEqual(letters(root, { minSquareFeet: "2000" }), ["A", "C", "D", "F", "G"], "B (900) and E (1500) are known and below; D and G have no floor");
  assert.deepEqual(letters(root, { min_square_feet: "2,000" }), ["A", "C", "D", "F", "G"], "commas and snake_case");
  assert.deepEqual(letters(root, { maxSquareFeet: "1500" }), ["B", "D", "E", "G"], "B (900) and E (1500) fit; A, C and F are known and above");
  assert.deepEqual(letters(root, { minSquareFeet: "1000", maxSquareFeet: "6000" }), ["A", "C", "D", "E", "G"], "F (12,000) and B (900) are out; D and G have no floor");
});

test("size filter: confirmed-size rows come first (newest first within each group), then unconfirmed; only the unconfirmed are flagged", () => {
  const root = world();
  const rowsOf = (input: Partial<SearchInput>) => withSearchStore(root, (store) => store.search({ kind: "supply", limit: 100, ...input }).rows);
  // Newest first: G, F, E, D, C, B, A (one day apart). Floor >= 2000: confirmed F, C, A; unconfirmed G, D.
  const floor = rowsOf({ minSquareFeet: 2000 });
  assert.deepEqual(floor.map((r) => r.messageIds[0].replace("msg-", "")), ["F", "C", "A", "G", "D"]);
  assert.deepEqual(
    floor.map((r) => r.sizeUnconfirmed ?? null),
    [null, null, null, true, true],
    "absent on the confirmed rows, true on the unconfirmed",
  );
  // Lot >= 2 acres: confirmed C, F, D (D is 5 acres, newer than C); unconfirmed G, E, B.
  const lot = rowsOf({ minLotSize: 2, lotSizeUnit: "acres" });
  assert.deepEqual(lot.map((r) => r.messageIds[0].replace("msg-", "")), ["F", "D", "C", "G", "E", "B"]);
  assert.deepEqual(lot.map((r) => r.sizeUnconfirmed ?? null), [null, null, null, true, true, true]);
  // No size filter: nothing is flagged and the order is the plain recency order.
  const plain = rowsOf({});
  assert.deepEqual(plain.map((r) => r.messageIds[0].replace("msg-", "")), ["G", "F", "E", "D", "C", "B", "A"]);
  assert.ok(plain.every((r) => r.sizeUnconfirmed === undefined));
});

test("size filter: pages are confirmed-first; unconfirmed rows spill onto later pages; total counts both", () => {
  const root = world();
  const page = (offset: number, limit: number) =>
    withSearchStore(root, (store) => store.search({ kind: "supply", minSquareFeet: 2000, limit, offset }));
  const first = page(0, 3);
  assert.deepEqual(first.rows.map((r) => r.messageIds[0].replace("msg-", "")), ["F", "C", "A"], "page 1 is the three confirmed rows");
  assert.ok(first.rows.every((r) => r.sizeUnconfirmed === undefined));
  assert.equal(first.total, 5, "total is the post-filter count: three confirmed plus G and D");
  const second = page(3, 3);
  assert.deepEqual(second.rows.map((r) => r.messageIds[0].replace("msg-", "")), ["G", "D"]);
  assert.ok(second.rows.every((r) => r.sizeUnconfirmed === true));
  assert.equal(second.total, 5);
});

test("size filter: a range (2000 to 8000 sq ft) is unconfirmed, never in range or out", () => {
  const range = supplyRow({ id: "H", area: "Maraval", type: "house", price: 1_000_000, beds: 2, text: "Invented house listing.", floor: [2000, 8000] }, 7);
  const root = world(WITH(range));
  assert.ok(letters(root, { minSquareFeet: "2000" }).includes("H"), "kept for a minimum it may meet");
  assert.ok(letters(root, { maxSquareFeet: "1500" }).includes("H"), "kept for a maximum it may be under: a range is not known to be out");
  assert.deepEqual(letters(root, { maxSquareFeet: "1500" }), ["B", "D", "E", "G", "H"]);
  const flagged = withSearchStore(root, (store) => store.search({ kind: "supply", maxSquareFeet: 1500, limit: 100 }).rows.find((r) => r.messageIds[0] === "msg-H"));
  assert.equal(flagged?.sizeUnconfirmed, true);
});

test("lot size: acres and sq ft compare as sq ft; 2 acres is 87,120; a known lot outside the bound is left out, no lot is kept", () => {
  const root = world();
  assert.deepEqual(letters(root, { minLotSize: "2", lotSizeUnit: "acres" }), ["B", "C", "D", "E", "F", "G"], "C's lot is exactly 2 acres (87,120 sq ft); A (1 acre) is out");
  assert.deepEqual(letters(root, { minLotSize: "87120", lotSizeUnit: "sq_ft" }), ["B", "C", "D", "E", "F", "G"]);
  assert.deepEqual(letters(root, { maxLotSize: "1", lot_size_unit: "acres" }), ["A", "B", "E", "G"], "one acre is 43,560 sq ft; C, D and F are known and above");
  assert.deepEqual(letters(root, { minLotSize: "90000", lotSizeUnit: "sq_ft" }), ["B", "D", "E", "F", "G"], "C (87,120) is known and below");
  assert.equal(parseLotUnit("sq ft"), "sq_ft");
});

test("lot size: a bound with no unit is a SearchInputError, as is an unknown unit", () => {
  assert.throws(() => searchInputFrom(new URLSearchParams("minLotSize=2")), (e: unknown) => e instanceof SearchInputError && /lotSizeUnit/.test((e as Error).message));
  assert.throws(() => searchInputFrom(new URLSearchParams("maxLotSize=2&lotSizeUnit=hectares")), SearchInputError);
  assert.throws(() => withSearchStore(world(), (s) => s.search({ kind: "supply", minLotSize: 2 })), SearchInputError, "the store refuses it too");
});

test("ftsPhrases: one OR-list per feature; a word ending in * is a prefix", () => {
  assert.equal(ftsPhrases(["pool", "swimming pool"]), '("pool" OR "swimming pool")');
  assert.equal(ftsPhrases(["agri*"]), '("agri"*)');
});

/* ---------------- the agent: rows, the place reply, the snapshot, external ---------------- */

test("agent rows: the new keys are there, the furnished code and place are computed, and the original text is never sent", async () => {
  const root = world();
  const r = await agentSearch(req("source=whatsapp&area=POS"), root, ENV, { places: async () => DIR });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.place, { name: "Port of Spain", kind: "place", region: "North West" });
  const rows = r.body.rows as Record<string, unknown>[];
  assert.equal(rows.length, 5);
  const a = rows.find((x) => x.price === 2_000_000)!;
  assert.equal(a.furnishing, "FF");
  assert.equal(a.place, "Maraval");
  assert.equal(a.region, "North West");
  assert.equal(a.floorSqftMin, 2000);
  assert.equal(a.lotSqftMin, 43560);
  assert.equal(a.lotSqftMax, 43560);
  const g = rows.find((x) => x.price === 2_500_000)!;
  assert.equal(g.furnishing, null, "flexible is no code");
  const flat = JSON.stringify(rows);
  assert.equal(flat.includes("HAWK"), false, "the original text is never sent");
  assert.equal(flat.includes("Invented"), false);
  assert.equal(flat.includes("originalText"), false);
  assert.equal(flat.includes("groupName"), false);
});

test("agent rows without a place list: place and region are null, and no place key in the reply", async () => {
  const root = world();
  const r = await agentSearch(req("source=whatsapp"), root, ENV, { places: async () => null });
  assert.equal(r.status, 200);
  assert.equal("place" in r.body, false);
  const row = (r.body.rows as Record<string, unknown>[])[0];
  assert.equal(row.place, null);
  assert.equal(row.region, null);
});

test("the external listings are skipped for the WhatsApp-only filters, with a reason; source=external with one is a 400", async () => {
  const root = world();
  const calls: unknown[] = [];
  const market = async (c: unknown) => {
    calls.push(c);
    return { status: "ok", listings: [], failed: 0 } as unknown as DeskResult;
  };
  for (const q of ["features=pool", "style=house", "usage=residential", "furnishedStatus=FF", "minSquareFeet=1000", "minLotSize=1&lotSizeUnit=acres"]) {
    const r = await agentSearch(req(`area=Maraval&${q}`), root, ENV, { market, places: async () => null });
    assert.equal(r.status, 200, q);
    const ext = r.body.external as Record<string, unknown>;
    assert.equal(ext.status, "skipped", q);
    assert.equal(ext.reason, WHATSAPP_ONLY_REASON, q);
    const bad = await agentSearch(req(`area=Maraval&source=external&${q}`), root, ENV, { market, places: async () => null });
    assert.equal(bad.status, 400, q);
    assert.equal(bad.body.error, WHATSAPP_ONLY_REASON, q);
  }
  assert.equal(calls.length, 0, "the market is never asked for these filters");
});

test("snapshot: an area that names a place counts the areas inside it, and says how it was read; without the list it is the text", () => {
  const root = world();
  const withPlace = agentSnapshot(req("kind=supply&area=POS"), root, ENV, DIR);
  assert.equal(withPlace.status, 200);
  assert.deepEqual(withPlace.body.place, { name: "Port of Spain", kind: "place", region: "North West" });
  // Groups are per area, type and sale or rent, so an area can appear more than once.
  const areas = [...new Set((withPlace.body.groups as { area: string }[]).map((g) => g.area))].sort();
  assert.deepEqual(areas, ["Maraval", "Moka", "Port of Spain"]);
  const counted = (withPlace.body.groups as { area: string; count: number }[]).reduce((n, g) => n + g.count, 0);
  assert.equal(counted, 5, "A, B, C, F and G");

  const text = agentSnapshot(req("kind=supply&area=POS"), root, ENV, null);
  assert.equal("place" in text.body, false);
  assert.deepEqual(text.body.groups, [], "POS as text matches nothing");
});

/* ---------------- the CRM place list (read only, cached, fails closed) ---------------- */

const CRM_ENV = { url: "https://crm.example.test", anonKey: "anon", email: "bot@example.test", password: "pw" };

function placeFetch(seen: string[], refuse: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/auth/")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    const table = url.pathname.split("/").pop()!;
    seen.push(table);
    if (refuse.includes(table)) return new Response("denied", { status: 403 });
    const off = Number(url.searchParams.get("offset") ?? 0);
    const rows: Record<string, unknown[]> = {
      places: PLACES.map((p) => ({ ...p, active: true })),
      place_aliases: ALIASES,
      properties: [{ id: 1, title: "Invented house", listing_type: "sale", price: 1, currency: "TTD", status: "active" }],
      listing_places: [],
    };
    return new Response(JSON.stringify(off ? [] : (rows[table] ?? [])), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("LiveCrmSource.placeList: flag off reads nothing and gives null; flag on reads only the places and aliases, and caches them", async () => {
  const seenOff: string[] = [];
  const off = new LiveCrmSource(new Crm(CRM_ENV as never, placeFetch(seenOff)));
  assert.equal(await off.placeList(), null);
  assert.equal(seenOff.length, 0, "no reads at all with the flag off");

  const seen: string[] = [];
  let t = 0;
  const on = new LiveCrmSource(new Crm(CRM_ENV as never, placeFetch(seen)), { places: true, now: () => t });
  const dir = await on.placeList();
  assert.ok(dir);
  assert.equal(dir.resolve("POS")?.name, "Port of Spain");
  assert.equal(seen.some((x) => x === "properties" || x === "listing_places"), false, "no properties and no listing tags");
  const reads = seen.length;
  await on.placeList();
  assert.equal(seen.length, reads, "cached: the second call reads nothing");
  t += 10 * 60_000 + 1;
  await on.placeList();
  assert.ok(seen.length > reads, "read again after ten minutes");
});

test("LiveCrmSource.placeList: a refused places table is null, not an error", async () => {
  const on = new LiveCrmSource(new Crm(CRM_ENV as never, placeFetch([], ["places"])), { places: true });
  assert.equal(await on.placeList(), null);
});

test("searchPlaceDirectory fails closed: no flag, or no CRM settings, is null and never reads or throws", async () => {
  assert.equal(await searchPlaceDirectory({}), null);
  assert.equal(await searchPlaceDirectory({ DESK_CONTROLLED_PLACES: "1" }), null, "flag on, no CRM settings");
  assert.equal(await searchPlaceDirectory({ DESK_CONTROLLED_PLACES: "off" }), null);
});

