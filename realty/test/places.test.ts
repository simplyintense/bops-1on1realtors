import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { automatchPairs, reapplyPenalties, type AutomatchAsk } from "../flow/automatch.ts";
import { liveCrmSeam } from "../flow/crm-seam.ts";
import { LiveCrmSource } from "../flow/live-crm.ts";
import { namedInListing, normPlace, PlaceDirectory, placeAreaRelation, placesEnabled, tagsByListing, type PlaceRow, type PlaceTag } from "../flow/places.ts";
import type { Listing } from "../flow/source.ts";
import { Crm } from "../crm.ts";

/** Controlled places (DESK_CONTROLLED_PLACES): the CRM's place list as the Desk's location source. Invented listings only. */

const NOW = new Date("2026-12-02T12:00:00.000Z");
const U = (slug: string, name: string): PlaceRow => ({ id: slug, slug, name, kind: "umbrella", umbrella_slug: slug, parent_id: null });
const P = (slug: string, name: string, umbrella: string, parent: string | null = null): PlaceRow => ({ id: slug, slug, name, kind: "place", umbrella_slug: umbrella, parent_id: parent ?? umbrella });
const ROWS: PlaceRow[] = [
  U("north-west", "North West"), U("south-east", "South East"), U("tobago", "Tobago"), U("international", "International"), U("central", "Central"),
  P("port-of-spain", "Port of Spain", "north-west"), P("maraval", "Maraval", "north-west", "port-of-spain"), P("moka", "Moka", "north-west", "maraval"),
  P("westmoorings", "Westmoorings", "north-west"), P("princes-town", "Princes Town", "south-east"), P("scarborough", "Scarborough", "tobago"),
  P("miami", "Miami", "international"), P("chaguanas", "Chaguanas", "central"), P("saint-anns", "St. Ann's", "north-west", "port-of-spain"),
];
const DIR = new PlaceDirectory(ROWS, [{ place_id: "moka", alias_norm: "moka maraval" }, { place_id: "saint-anns", alias_norm: "saint anns" }]);

const tags = (exact: string, parents: string[] = []): PlaceTag[] => {
  const umbrella = ROWS.find((r) => r.id === exact)!.umbrella_slug;
  return [{ placeId: exact, relation: "exact", isPrimary: true }, ...parents.map((p) => ({ placeId: p, relation: "parent" as const, isPrimary: false })), { placeId: umbrella, relation: "umbrella", isPrimary: false }];
};

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({ id: "ask-1", area: "Moka", beds: 3, budget: 2_000_000, currency: "TTD", type: "house", listingType: "sale", lastSeenAt: NOW.toISOString(), ...over });
const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1", title: "Test house", listingType: "sale", area: "Moka", price: 2_000_000, currency: "TTD", beds: 3, baths: 2, agentId: 7, status: "active", url: "https://example.test/1", propertyKind: "residential_sale", ...over,
});
const AREAS = new MemoryAreaResolver([
  { name: "Moka", region: "North West", neighbours: ["Maraval"] },
  { name: "Maraval", region: "North West", neighbours: ["Moka"] },
  { name: "Westmoorings", region: "North West" },
  { name: "Princes Town", region: "South" },
  { name: "Scarborough", region: "Tobago" },
]);

test("normPlace is the CRM's: st -> saint, mt -> mount, apostrophes and punctuation dropped", () => {
  assert.equal(normPlace("St. Ann's"), "saint anns");
  assert.equal(normPlace("Mt  Hope"), "mount hope");
  assert.equal(normPlace("Moka, Maraval"), "moka maraval");
});

test("resolve: names, aliases, taught aliases, an 'area' suffix, the first comma part, a place named inside", () => {
  assert.equal(DIR.resolve("moka")?.id, "moka");
  assert.equal(DIR.resolve("Moka, Maraval")?.id, "moka", "an alias row");
  assert.equal(DIR.resolve("St Anns")?.id, "saint-anns");
  assert.equal(DIR.resolve("Maraval area")?.id, "maraval");
  assert.equal(DIR.resolve("Westmoorings, Diego Martin")?.id, "westmoorings");
  assert.equal(DIR.resolve("a house in princes town please")?.id, "princes-town");
  assert.equal(DIR.resolve("Atlantis"), null);
  assert.equal(DIR.resolve("WM"), null);
  assert.equal(DIR.withTaughtAliases([{ alias: "WM", canonical: "Westmoorings" }]).resolve("wm")?.id, "westmoorings", "a taught Desk name is an alias");
  assert.equal(DIR.resolve("South East")?.kind, "umbrella");
});

test("relations: exact, parent tag, inside, region, outside, other island, international", () => {
  const rel = (ask: string, t: PlaceTag[]) => placeAreaRelation(DIR, ask, { placeTags: t })?.kind ?? null;
  assert.equal(rel("Moka", tags("moka", ["maraval", "port-of-spain"])), "exact");
  assert.equal(rel("Maraval", tags("moka", ["maraval", "port-of-spain"])), "parent-tag", "a Maraval ask counts a Moka listing as the same area");
  assert.equal(rel("Moka", tags("maraval", ["port-of-spain"])), "inside", "a Moka ask vs a Maraval-only listing is nearby");
  assert.equal(rel("North West", tags("moka", ["maraval"])), "region");
  assert.equal(rel("South East", tags("princes-town")), "region");
  assert.equal(rel("Westmoorings", tags("moka", ["maraval"])), "outside");
  assert.equal(rel("Scarborough", tags("moka", ["maraval"])), "never");
  assert.equal(rel("Moka", tags("scarborough")), "never");
  assert.equal(rel("Miami", tags("moka", ["maraval"])), "never", "International is its own region");
  assert.equal(rel("Moka", tags("miami")), "never");
  assert.equal(rel("International", tags("miami")), "region");
  assert.equal(rel("Central", tags("moka")), "never");
  assert.equal(rel("Moka", []), null, "untagged: the old text rules decide");
  assert.equal(rel("Atlantis", tags("moka")), null, "unknown ask: the old text rules decide");
});

test("automatchPairs with the list: exact 30, parent tag nearby 15 (not the same area), inside nearby 15, other island never", async () => {
  const moka = LISTING({ id: "1384", area: "Moka", placeTags: tags("moka", ["maraval", "port-of-spain"]) });
  const maraval = LISTING({ id: "1285", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const tobago = LISTING({ id: "9", area: "Scarborough", placeTags: tags("scarborough") });
  const mokaAsk = await automatchPairs([ASK()], [moka, maraval, tobago], AREAS, NOW, null, DIR);
  const by = new Map(mokaAsk.map((p) => [p.listing.id, p]));
  assert.equal(by.get("1384")?.parts.area, 30);
  assert.equal(by.get("1384")?.areaRelation, "same");
  assert.equal(by.get("1285")?.parts.area, 15, "Moka ask, Maraval-only listing: nearby");
  assert.equal(by.get("1285")?.areaRelation, "nearby");
  assert.equal(by.has("9"), false);
  const maravalAsk = await automatchPairs([ASK({ area: "Maraval" })], [moka, maraval], AREAS, NOW, null, DIR);
  const m = new Map(maravalAsk.map((p) => [p.listing.id, p]));
  assert.equal(m.get("1285")?.parts.area, 30);
  assert.equal(m.get("1384")?.parts.area, 15, "a Maraval ask vs a Moka listing (its parent tag) is nearby, as much as inside");
  assert.equal(m.get("1384")?.areaRelation, "nearby");
  assert.match(m.get("1384")!.reason, /Nearby: Moka is in Maraval/);
});

test("a city ask (Port of Spain) vs a listing tagged with a child place is nearby 15, not the same area", async () => {
  const moka = LISTING({ id: "1384", area: "Moka", placeTags: tags("moka", ["maraval", "port-of-spain"]) });
  const pairs = await automatchPairs([ASK({ area: "Port of Spain" })], [moka], AREAS, NOW, null, DIR);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].areaRelation, "nearby");
  assert.equal(pairs[0].parts.area, 15);
  assert.match(pairs[0].reason, /Nearby: Moka is in Port of Spain/);
});

test("an exact place tag still scores the same area, 30, for a city ask on its own place", async () => {
  const pos = LISTING({ id: "p", area: "Port of Spain", placeTags: tags("port-of-spain") });
  const [pair] = await automatchPairs([ASK({ area: "Port of Spain" })], [pos], AREAS, NOW, null, DIR);
  assert.equal(pair.areaRelation, "same");
  assert.equal(pair.parts.area, 30);
});

test("the named override does not lift a descendant to 30 (Port of Spain ask, Maraval listing named 'Maraval, Port of Spain'); it still does for inside", async () => {
  const maraval = LISTING({ id: "m", area: "Maraval", address: "Maraval, Port of Spain", placeTags: tags("maraval", ["port-of-spain"]) });
  const [desc] = await automatchPairs([ASK({ area: "Port of Spain" })], [maraval], AREAS, NOW, null, DIR);
  assert.equal(desc.parts.area, 15, "the address names the ancestor the ask is for: still a descendant expansion");
  assert.equal(desc.areaRelation, "nearby");
  const named = LISTING({ id: "n", area: "Maraval", title: "Moka Heights, Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const [inside] = await automatchPairs([ASK({ area: "Moka" })], [named], AREAS, NOW, null, DIR);
  assert.equal(inside.parts.area, 30, "a Moka ask on a Maraval-tagged listing whose title names Moka: same area, as before");
});

test("a region-only ask is capped at 74 even with every other part full, and stays capped after reapplyPenalties", async () => {
  const full = LISTING({ id: "r", area: "Moka", placeTags: tags("moka", ["maraval"]) });
  const [pair] = await automatchPairs([ASK({ area: "North West" })], [full], AREAS, NOW, null, DIR);
  assert.equal(pair.parts.area, 20, "the region's points, not a place's");
  assert.equal(pair.score, 74, "every other part is full, so the cap is what holds it below strong");
  assert.match(pair.reason, /region only, cannot reach a strong match/);
  assert.equal(pair.penalty?.cap, 74);
  const [again] = reapplyPenalties([{ ...pair, score: 100 }]);
  assert.equal(again.score, 74, "a later rescore that lifts the pair back up is capped again");
});

test("automatchPairs without the list (flag off) scores exactly as before, tags or not", async () => {
  const listings = [LISTING({ id: "1384", area: "Moka", placeTags: tags("moka", ["maraval"]) }), LISTING({ id: "1285", area: "Maraval" }), LISTING({ id: "2", area: "Westmoorings" })];
  const asks = [ASK(), ASK({ id: "ask-2", area: "Maraval" }), ASK({ id: "ask-3", area: "North West" })];
  const strip = (ps: Awaited<ReturnType<typeof automatchPairs>>) => ps.map((p) => [p.ask.id, p.listing.id, p.score, p.reason, p.areaRelation]);
  const before = await automatchPairs(asks, listings.map((l) => ({ ...l, placeTags: undefined })), AREAS, NOW, null);
  const off = await automatchPairs(asks, listings, AREAS, NOW, null, null);
  assert.deepEqual(strip(off), strip(before));
});

test("an untagged listing, or two unrelated tagged places, fall back to the old area rules unchanged", async () => {
  const untagged = await automatchPairs([ASK({ area: "Maraval" })], [LISTING({ id: "u", area: "Moka" })], AREAS, NOW, null, DIR);
  const off = await automatchPairs([ASK({ area: "Maraval" })], [LISTING({ id: "u", area: "Moka" })], AREAS, NOW, null, null);
  assert.deepEqual(untagged.map((p) => [p.score, p.reason]), off.map((p) => [p.score, p.reason]));
  // Two unrelated places on the list: the old rules decide, exactly as with the flag off (the CRM's hierarchy isn't complete everywhere).
  const loose = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West", neighbours: ["Moka"] }, { name: "Moka", region: "North West", neighbours: ["Westmoorings"] }]);
  const tagged = LISTING({ id: "1384", area: "Moka", placeTags: tags("moka", ["maraval"]) });
  const on = await automatchPairs([ASK({ area: "Westmoorings" })], [tagged], loose, NOW, null, DIR);
  const was = await automatchPairs([ASK({ area: "Westmoorings" })], [tagged], loose, NOW, null, null);
  assert.equal(on.length, 1);
  assert.deepEqual(on.map((p) => [p.score, p.reason]), was.map((p) => [p.score, p.reason]));
});

test("taught pairs still decide between two unrelated tagged places (drive time, apart), as with the flag off", async () => {
  const taught = {
    places: ["Moka", "Westmoorings", "Princes Town"].map((name) => ({ name, market: null, lat: null, lon: null, note: null })),
    aliases: [],
    relations: [{ a: "Moka", b: "Westmoorings", nearby: true, minutes: 12, km: 6, note: null }],
  };
  const knowledge = { source: "test", builtAt: "", places: [], taught };
  const wm = LISTING({ id: "2", area: "Westmoorings", placeTags: tags("westmoorings") });
  const on = await automatchPairs([ASK()], [wm], AREAS, NOW, knowledge, DIR);
  const off = await automatchPairs([ASK()], [{ ...wm, placeTags: undefined }], AREAS, NOW, knowledge, null);
  assert.equal(on.length, 1);
  assert.deepEqual(on.map((p) => [p.score, p.reason, p.areaRelation]), off.map((p) => [p.score, p.reason, p.areaRelation]));
  assert.equal(on[0].areaRelation, "nearby");
});

test("DESK_CONTROLLED_PLACES is off unless set to 1/true/on/yes", () => {
  assert.equal(placesEnabled({}), false);
  assert.equal(placesEnabled({ DESK_CONTROLLED_PLACES: "0" }), false);
  assert.equal(placesEnabled({ DESK_CONTROLLED_PLACES: "1" }), true);
  assert.equal(placesEnabled({ DESK_CONTROLLED_PLACES: " TRUE " }), true);
});

test("tagsByListing groups listing_places rows by property", () => {
  const m = tagsByListing([{ property_id: 5, place_id: "moka", is_primary: true, relation: "exact" }, { property_id: 5, place_id: "maraval", is_primary: false, relation: "parent" }]);
  assert.deepEqual(m.get("5")?.map((t) => t.placeId), ["moka", "maraval"]);
});

// A fake CRM over fetch: properties plus (optionally) the three place tables.
function fakeFetch(withPlaces: boolean, seen: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/auth/")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    const table = url.pathname.split("/").pop()!;
    seen.push(table);
    const off = Number(url.searchParams.get("offset") ?? 0);
    const rows: Record<string, unknown[]> = {
      properties: [{ id: 1384, title: "Moka house", listing_type: "sale", city: "Moka, Maraval", neighborhood: null, region: "North West", price: 2000000, currency: "TTD", bedrooms: 3, bathrooms: 2, status: "active", slug: "moka-house" }],
      places: withPlaces ? ROWS : [],
      place_aliases: [],
      listing_places: withPlaces ? tags("moka", ["maraval"]).map((t) => ({ property_id: 1384, place_id: t.placeId, is_primary: t.isPrimary, relation: t.relation })) : [],
    };
    if (!withPlaces && table.startsWith("place")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(off ? [] : (rows[table] ?? [])), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const CRM_ENV = { url: "https://crm.example.test", anonKey: "anon", email: "bot@example.test", password: "pw" };

test("LiveCrmSource: flag off never reads the place tables; flag on tags listings and names them by their primary place", async () => {
  const seenOff: string[] = [];
  const off = new LiveCrmSource(new Crm(CRM_ENV as never, fakeFetch(true, seenOff)));
  const offListings = await off.listings();
  assert.equal(seenOff.some((t) => t.startsWith("place") || t === "listing_places"), false);
  assert.equal(offListings[0]?.placeTags, undefined);
  assert.equal(await off.placeDirectory(), null);

  const seenOn: string[] = [];
  const on = new LiveCrmSource(new Crm(CRM_ENV as never, fakeFetch(true, seenOn)), { places: true });
  const state = await liveCrmSeam(on).listings();
  assert.equal(state.status, "ok");
  if (state.status !== "ok") return;
  assert.equal(state.listings[0]?.area, "Moka");
  assert.equal(state.listings[0]?.legacyArea, "Moka, Maraval");
  assert.equal(state.listings[0]?.placeTags?.length, 3);
  assert.ok(state.places && state.places.size > 0);

  // The place tables missing (an older CRM): no tags, no directory, and the listings read exactly as with the flag off.
  const gone = new LiveCrmSource(new Crm(CRM_ENV as never, fakeFetch(false, [])), { places: true });
  const goneState = await liveCrmSeam(gone).listings();
  assert.equal(goneState.status, "ok");
  if (goneState.status === "ok") {
    assert.equal(goneState.places, undefined);
    assert.deepEqual(goneState.listings, offListings);
  }
});

/** The listing's own words beat a broader tag: a Moka ask, a listing tagged only Maraval whose title or address says Moka. */
test("namedIn: a place named in a title or address, never as a street, a landmark it is near, or part of a longer name", () => {
  const moka = DIR.get("moka")!;
  assert.equal(DIR.namedIn(moka, "Moka 3 bedroom house for sale"), true);
  assert.equal(DIR.namedIn(moka, "12 Moka, Maraval"), true);
  assert.equal(DIR.namedIn(moka, "MOKA GOLF COURSE ESTATE"), true, "a different case, and words after the name");
  assert.equal(DIR.namedIn(moka, "5 Moka Road, Maraval"), false, "a street");
  assert.equal(DIR.namedIn(moka, "Maraval house near Moka"), false, "near");
  assert.equal(DIR.namedIn(moka, "Maraval house, close to Moka golf course"), false, "close to");
  assert.equal(DIR.namedIn(moka, "off Moka Drive"), false);
  assert.equal(DIR.namedIn(moka, "Mokalicious"), false, "a whole word only");
  assert.equal(DIR.namedIn(moka, "Maraval 3 bed house"), false);
  assert.equal(DIR.namedIn(moka, null), false);
  assert.equal(DIR.namedIn(moka, ""), false);
  // A shorter place inside a longer known name is read as the longer one.
  const longer = new PlaceDirectory([...ROWS, P("moka-gardens", "Moka Gardens", "north-west", "maraval")], []);
  assert.equal(longer.namedIn(longer.get("moka")!, "Moka Gardens townhouse"), false);
  assert.equal(longer.namedIn(longer.get("moka-gardens")!, "Moka Gardens townhouse"), true);
  // An alias counts: "St Anns" for St. Ann's.
  assert.equal(DIR.namedIn(DIR.get("saint-anns")!, "Charming home in St Anns"), true);
});

test("namedInListing: only a specific place; umbrellas and unknown asks never", () => {
  const l = { title: "Moka house", address: null };
  assert.equal(namedInListing(DIR, "Moka", l)?.where, "title");
  assert.equal(namedInListing(DIR, "moka area", l)?.place.id, "moka");
  assert.equal(namedInListing(DIR, "Moka", { title: "House", address: "7 Moka, Maraval" })?.where, "address");
  assert.equal(namedInListing(DIR, "North West", { title: "North West house", address: null }), null, "an umbrella is not a place");
  assert.equal(namedInListing(DIR, "Atlantis", { title: "Atlantis house", address: null }), null);
  assert.equal(namedInListing(DIR, "Maraval", l), null, "the title says Moka, not Maraval");
});

test("automatchPairs: a Maraval-tagged listing whose title or address names Moka is the same area for a Moka ask (30, not 15)", async () => {
  const byTitle = LISTING({ id: "t", title: "Moka golf course house", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const byAddress = LISTING({ id: "a", title: "Lovely family home", address: "3 Moka, Maraval", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const plain = LISTING({ id: "p", title: "Lovely family home", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const street = LISTING({ id: "s", title: "Lovely family home", address: "5 Moka Road", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const near = LISTING({ id: "n", title: "Maraval home near Moka", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const ps = await automatchPairs([ASK()], [byTitle, byAddress, plain, street, near], AREAS, NOW, null, DIR);
  const by = new Map(ps.map((p) => [p.listing.id, p]));
  assert.equal(by.get("t")?.parts.area, 30);
  assert.equal(by.get("t")?.areaRelation, "same");
  assert.match(by.get("t")!.reason, /^Same area \(Moka, named in the listing's title\)/);
  assert.equal(by.get("a")?.parts.area, 30);
  assert.match(by.get("a")!.reason, /^Same area \(Moka, named in the listing's address\)/);
  assert.equal(by.get("p")?.parts.area, 15, "no words of Moka: still nearby");
  assert.equal(by.get("s")?.parts.area, 15, "a street named Moka is not Moka");
  assert.equal(by.get("n")?.parts.area, 15, "near Moka is not in Moka");
  assert.equal(by.get("t")!.score - by.get("p")!.score, 15, "the lift is exactly the 15 area points");
});

test("a no-budget, no-beds Moka ask: the Rosalind case goes from 40 to 55, and does not become strong", async () => {
  const ask = ASK({ budget: null, beds: null, type: null });
  const tagged = LISTING({ id: "r", title: "Moka Valley house", area: "Maraval", beds: 3, placeTags: tags("maraval", ["port-of-spain"]) });
  const [after] = await automatchPairs([ask], [tagged], AREAS, NOW, null, DIR);
  const [before] = await automatchPairs([ask], [{ ...tagged, title: "Valley house" }], AREAS, NOW, null, DIR);
  assert.equal(after.score - before.score, 15);
  assert.ok(after.score < 75, `${after.score} stays below strong`);
});

test("the new title rule touches only a listing whose tags put the asked place inside it: other islands and unrelated places are as before", async () => {
  const tobago = LISTING({ id: "9", title: "Moka house", area: "Scarborough", placeTags: tags("scarborough") });
  const westmoorings = LISTING({ id: "w", title: "Moka house", area: "Westmoorings", placeTags: tags("westmoorings") });
  const exact = LISTING({ id: "e", title: "Moka house", area: "Moka", placeTags: tags("moka", ["maraval"]) });
  const ps = await automatchPairs([ASK()], [tobago, westmoorings, exact], AREAS, NOW, null, DIR);
  const by = new Map(ps.map((p) => [p.listing.id, p]));
  assert.equal(by.has("9"), false, "Tobago never meets Trinidad, whatever the title says");
  // Two unrelated tagged places: the old rules decide (they have always read the title), not the new rule.
  assert.equal(by.get("w")?.reason.startsWith("Same area (Moka),"), true);
  assert.doesNotMatch(by.get("w")!.reason, /named in the listing/);
  // An exact tag is untouched: the same words as before.
  assert.equal(by.get("e")?.parts.area, 30);
  assert.doesNotMatch(by.get("e")!.reason, /named in the listing/);
});

test("with the list off the area rules are the old ones: the new title rule only reads the controlled place list", async () => {
  const l = LISTING({ id: "t", title: "Moka golf course house", area: "Maraval", placeTags: tags("maraval", ["port-of-spain"]) });
  const off = await automatchPairs([ASK()], [l], AREAS, NOW, null, null);
  const before = await automatchPairs([ASK()], [{ ...l, placeTags: undefined }], AREAS, NOW, null);
  assert.deepEqual(off.map((p) => [p.score, p.reason]), before.map((p) => [p.score, p.reason]));
});
