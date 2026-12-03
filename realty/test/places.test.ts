import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { automatchPairs, type AutomatchAsk } from "../flow/automatch.ts";
import { liveCrmSeam } from "../flow/crm-seam.ts";
import { LiveCrmSource } from "../flow/live-crm.ts";
import { normPlace, PARENT_TAG_AREA, PlaceDirectory, placeAreaRelation, placesEnabled, tagsByListing, type PlaceRow, type PlaceTag } from "../flow/places.ts";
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

test("automatchPairs with the list: exact 30, parent tag 25 (below exact), inside nearby 15, other island never", async () => {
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
  assert.equal(m.get("1384")?.parts.area, PARENT_TAG_AREA);
  assert.ok(PARENT_TAG_AREA < 30 && PARENT_TAG_AREA > 15);
  assert.equal(m.get("1384")?.areaRelation, "same");
  assert.match(m.get("1384")!.reason, /In Maraval \(listed in Moka\)/);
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
