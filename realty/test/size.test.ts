import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BASE_POINTS, FAIR, LOT_BAND, LOT_WEIGHT, STRONG, WEIGHT, bandOf, lotFit, scorePair, totalScore, askOf, type AutomatchAsk, type DemandRow } from "../flow/automatch.ts";
import { interpret, keepStoredSizes, postRecordOf, reparsePost, type PostRecord } from "../flow/periskope.ts";
import { SQFT_PER_ACRE, SQFT_PER_PERCH, findSizes, findSizesDetailed, lotSqftOfListing, sizeLabel, sizeOfField } from "../flow/size.ts";
import type { Listing } from "../flow/source.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { SearchStore, withSearchStore } from "../node/search-store.ts";
import { DatabaseSync } from "node:sqlite";
import { crmSourceFromEnv } from "../flow/live-crm.ts";

/** Floor and lot size: the parser (flow/size.ts), its storage, and the lot part of the Auto-Match score. Invented data only. */

const lot = (t: string, type?: string) => findSizes(t, { type }).lot;
const floor = (t: string, type?: string) => findSizes(t, { type }).floor;

test("every unit reads to canonical sq ft", () => {
  assert.deepEqual(floor("Apt 1200 sf 2 bed"), { min: 1200, max: null });
  assert.deepEqual(floor("1,800 sqft house"), { min: 1800, max: null });
  assert.deepEqual(floor("office 2000 sq. ft. available"), { min: 2000, max: null });
  assert.deepEqual(floor("1500 sq ft house"), { min: 1500, max: null });
  assert.deepEqual(floor("250 sq m apartment"), { min: 2691, max: null });
  assert.deepEqual(floor("250m² house"), { min: 2691, max: null });
  assert.deepEqual(lot("1 acre of land"), { min: SQFT_PER_ACRE, max: null });
  assert.deepEqual(lot("0.25 acre lot"), { min: 10890, max: null });
  assert.deepEqual(lot("2 acres Arima"), { min: 2 * SQFT_PER_ACRE, max: null });
  assert.deepEqual(lot("18 perches in Arouca"), { min: Math.round(18 * SQFT_PER_PERCH), max: null });
  assert.equal(SQFT_PER_PERCH, 272.25);
  assert.deepEqual(lot("2 hectares Tobago"), { min: 215278, max: null });
  assert.deepEqual(lot("half an acre in Santa Cruz"), { min: 21780, max: null });
  assert.deepEqual(lot("1/4 acre"), { min: 10890, max: null });
  assert.deepEqual(lot("5 acreage"), { min: 5 * SQFT_PER_ACRE, max: null });
});

test("ac is an acre only straight after a figure, and never air conditioning", () => {
  assert.deepEqual(lot("0.5 ac in Arima"), { min: 21780, max: null });
  assert.deepEqual(lot("1.5ac lot"), { min: 65340, max: null });
  for (const t of ["fully ac 2 bed", "A/C throughout", "3 bed 2 bath AC", "2 ac units", "3 AC in bedrooms", "1 AC/fan", "Unfurnished 🛌3 AC Bedrooms 🛁2 Bathrooms", "1 AC Bedroom 1 Bathroom", "2 AC bedrooms | 1 bathroom", "acreage available"]) {
    assert.deepEqual(findSizes(t), { floor: null, lot: null }, t);
  }
});

test("floor versus lot is told by the words next to the figure", () => {
  assert.deepEqual(findSizes("3 bed house in Maraval 2,500 sq ft on 10,000 sq ft lot"), { floor: { min: 2500, max: null }, lot: { min: 10000, max: null } });
  assert.deepEqual(findSizes("warehouse 10,000 sq ft on 1 acre"), { floor: { min: 10000, max: null }, lot: { min: SQFT_PER_ACRE, max: null } });
  assert.deepEqual(findSizes("Land size: 25,000 sq ft. House: 3,000 sq ft"), { floor: { min: 3000, max: null }, lot: { min: 25000, max: null } });
  assert.deepEqual(findSizes("building lot 6000 sq ft"), { floor: null, lot: { min: 6000, max: null } });
  assert.deepEqual(findSizes("Looking for land 5000 sqft Couva", { type: "land" }), { floor: null, lot: { min: 5000, max: null } });
  assert.deepEqual(findSizes("Apt 1200 sf 2 bed 2 bath"), { floor: { min: 1200, max: null }, lot: null });
});

test("ranges, minimums and maximums", () => {
  assert.deepEqual(lot("1-2 acres Cunupia"), { min: SQFT_PER_ACRE, max: 2 * SQFT_PER_ACRE });
  assert.deepEqual(lot("between 5,000 and 8,000 sqft land"), { min: 5000, max: 8000 });
  assert.deepEqual(lot("up to 1 acre"), { min: null, max: SQFT_PER_ACRE });
  assert.deepEqual(lot("Min 5000 sq ft lot, 3 bed"), { min: 5000, max: null });
  assert.deepEqual(lot("3 bed house 1/2 acre or more"), { min: 21780, max: null });
  assert.deepEqual(lot("Lot 5 - 1 acre"), { min: SQFT_PER_ACRE, max: null }, "a lot number is not a range");
});

test("a label right after the figure decides floor or lot, and a text naming several figures is flagged ambiguous", () => {
  assert.deepEqual(findSizes("- 7,000 sq. ft. of living area\n- 21,000 sqft. Land\n- 5 minute drive"), { floor: { min: 7000, max: null }, lot: { min: 21000, max: null } });
  const several = findSizesDetailed("Unit 15: 906 sq. ft. Unit 16: 1,200 sq. ft. rent $14 per sq. ft.");
  assert.equal(several.floor?.min, 906, "the first figure is kept");
  assert.equal(several.ambiguous.floor, true);
  assert.equal(findSizesDetailed("Approx. 1,500 sq ft, 1,500 sq. ft. living space").ambiguous.floor, false, "the same figure twice is not ambiguous");
  assert.equal(findSizesDetailed("2,500 sq ft on a 10,000 sq ft lot").ambiguous.lot, false);
  assert.deepEqual(findSizes("Office 1: 240 sq. ft. – TT$3,500/month • Office 4: 280 sq. ft."), { floor: null, lot: null }, "different figures for one kind: no size, no guess");
  assert.deepEqual(findSizes("Unit 15: 906 sq. ft. Unit 16: 1,200 sq. ft. 2,500 sq ft on a 10,000 sq ft lot"), { floor: null, lot: { min: 10000, max: null } }, "an ambiguous kind is dropped; the other kind stands");
  assert.deepEqual(findSizes("Approx. 1,500 sq ft, 1,500 sq. ft. living space"), { floor: { min: 1500, max: null }, lot: null }, "the same figure twice is one size");
});

test("phone numbers, prices and furnishing shorthand are not sizes", () => {
  for (const t of ["Contact 868-555-2000 sf", "1868 555 2000sqft", "$450/sqft", "2 bed 2 bath SF furnished 7k", "5 sf", "TT$1,200,000 sf", "2 lots of land Chaguanas"]) {
    assert.deepEqual(findSizes(t), { floor: null, lot: null }, t);
  }
  assert.deepEqual(floor("Price TT$450 per sq ft, 1,800 sqft"), { min: 1800, max: null });
});

test("sizeOfField and lotSqftOfListing read the CRM's own fields", () => {
  assert.deepEqual(sizeOfField("1 acre"), { min: SQFT_PER_ACRE, max: null });
  assert.deepEqual(sizeOfField(1500, "sqft"), { min: 1500, max: null });
  assert.equal(sizeOfField("12000"), null, "a bare number with no unit is not guessed");
  assert.equal(lotSqftOfListing({ lot_size_value: 2.5, lot_size_unit: "acres" }), 108900);
  assert.equal(lotSqftOfListing({ lot_size_value: "8000", lot_size_unit: "sq_ft" }), 8000);
  assert.equal(lotSqftOfListing({ lot_size: "1/2 acre" }), 21780);
  assert.equal(lotSqftOfListing({ lot_size_value: 5, lot_size_unit: "furlongs" }), null);
  assert.equal(lotSqftOfListing({ lot_size: null }), null);
  assert.equal(sizeLabel(43560), "1 acre");
  assert.equal(sizeLabel(10000), "10,000 sq ft");
});

/* ---------------- storage: fill only when empty ---------------- */

const message = (id: string, body: string) => ({ messageId: id, chatId: "chat@g.us", sender: "18685550111@c.us", senderName: "Dana", chatName: "Test Group", body, hasText: true, textOnly: true, fromMe: false, mediaUrls: [], sentAt: null });
const recordOf = (id: string, body: string): PostRecord =>
  postRecordOf({ message: message(id, body), phone: "+18685550111", interpretation: interpret(body), sentAt: "2026-11-14T14:00:00.000Z" });

test("a post carries its parsed sizes, and null when it states none", () => {
  const withSizes = recordOf("m1", "3 bed house in Maraval for sale TT$2,500,000, 2,500 sq ft on a 10,000 sq ft lot");
  assert.equal(withSizes.floorSqftMin, 2500);
  assert.equal(withSizes.lotSqftMin, 10000);
  const none = recordOf("m2", "3 bed house in Maraval for sale TT$2,500,000");
  assert.equal(none.floorSqftMin ?? null, null);
  assert.equal(none.lotSqftMin ?? null, null);
});

test("a reparse fills a missing size but never overwrites a stored one", () => {
  const base = recordOf("m3", "3 bed house in Maraval for sale TT$2,500,000, lot 10,000 sq ft");
  const stored: PostRecord = { ...base, lotSqftMin: 12345, lotSqftMax: null, floorSqftMin: undefined, floorSqftMax: undefined };
  const again = reparsePost(stored);
  assert.equal(again.lotSqftMin, 12345, "the stored lot stays");
  const emptied: PostRecord = { ...base, lotSqftMin: undefined, lotSqftMax: undefined };
  assert.equal(reparsePost(emptied).lotSqftMin, 10000, "an empty lot is filled");
  const kept = keepStoredSizes({ ...base, floorSqftMin: 900, floorSqftMax: null }, { ...base, floorSqftMin: 5000 });
  assert.equal(kept.floorSqftMin, 900);
});

test("intake files no floor for a post that names several different floor areas, and a single figure is filed", () => {
  const several = recordOf("m6", "Office 1: 240 sq. ft. – TT$3,500/month • Office 4: 280 sq. ft.");
  assert.equal(several.floorSqftMin ?? null, null, "the first figure would be a guess");
  assert.equal(several.floorSqftMax ?? null, null);
  assert.equal(recordOf("m7", "Office 240 sq. ft. – TT$3,500/month").floorSqftMin, 240);
});

test("sizesOf: an ambiguous text fills no size, a single figure fills, and a stored size is kept", () => {
  const root = mkdtempSync(join(tmpdir(), "size-ambiguous-"));
  const row = (messageId: string, originalText: string, over: Record<string, unknown> = {}) => ({
    messageId, chatId: "c@g.us", groupName: "G", sentAt: "2026-11-02T12:00:00.000Z", category: "listing_for_rent", cobroke: false, senderPhone: "+18685550101", senderName: "A", firm: null,
    area: "Port of Spain", development: null, price: 3_500, currency: "TTD", beds: null, baths: null, type: "office", listingType: "rent", intent: "rent", propertyClass: "rent", notes: null,
    originalText, set: "supply", ...over,
  });
  const lines = [
    row("amb", "Office 1: 240 sq. ft. – TT$3,500/month • Office 4: 280 sq. ft."),
    row("one", "Office 240 sq. ft. – TT$3,500/month", { senderPhone: "+18685550102", price: 3_600 }),
    row("kept", "Office 1: 240 sq. ft. Office 4: 280 sq. ft.", { senderPhone: "+18685550103", price: 3_700, floorSqftMin: 260, floorSqftMax: null }),
  ];
  writeFileSync(join(root, "supply.jsonl"), lines.map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  writeFileSync(join(root, "demand.jsonl"), "", { mode: 0o600 });
  const rows = withSearchStore(root, (s) => s.search({ kind: "supply", limit: 50 })).rows;
  const byId = (id: string) => rows.find((r) => r.messageIds?.includes(id))!;
  assert.deepEqual([byId("amb").floorSqftMin, byId("amb").floorSqftMax], [null, null], "several figures for one kind: none filled");
  assert.equal(byId("one").floorSqftMin, 240, "a single figure fills");
  assert.equal(byId("kept").floorSqftMin, 260, "a stored size is kept as it is");
});

test("upsertPost fills a size only into a record that has none, and never replaces one", () => {
  const root = mkdtempSync(join(tmpdir(), "size-store-"));
  const store = new PeriskopeStore(root);
  const post = recordOf("m4", "3 bed house in Maraval for sale TT$2,500,000");
  assert.equal(store.upsertPost(post), "added");
  assert.equal(store.upsertPost({ ...post, lotSqftMin: 10000, lotSqftMax: null }), "refilled");
  assert.equal(store.supply()[0].lotSqftMin, 10000);
  assert.equal(store.upsertPost({ ...post, lotSqftMin: 99999, lotSqftMax: null }), "unchanged");
  assert.equal(store.supply()[0].lotSqftMin, 10000, "never overwritten");
});

test("the search db carries the size columns, reads them from text when a post has none, and migrates an older db", () => {
  const root = mkdtempSync(join(tmpdir(), "size-search-"));
  const row = (over: Record<string, unknown>) => ({
    messageId: "s1", chatId: "c@g.us", groupName: "G", sentAt: "2026-11-02T12:00:00.000Z", category: "listing_for_sale", cobroke: false, senderPhone: "+18685550101", senderName: "A", firm: null,
    area: "Maraval", development: null, price: 2_500_000, currency: "TTD", beds: 3, baths: 2, type: "house", listingType: "sale", intent: "buy", propertyClass: "sale", notes: null,
    originalText: "Three bed house in Maraval, 2,500 sq ft on 0.25 acre", set: "supply", ...over,
  });
  const lines = [row({}), row({ messageId: "s2", senderPhone: "+18685550102", area: "Westmoorings", price: 3_100_000, originalText: "Four bed villa in Westmoorings", lotSqftMin: 7000, lotSqftMax: null, floorSqftMin: 1800, floorSqftMax: null })];
  writeFileSync(join(root, "supply.jsonl"), lines.map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  writeFileSync(join(root, "demand.jsonl"), "", { mode: 0o600 });
  const rows = () => withSearchStore(root, (s) => s.search({ kind: "supply", limit: 50 })).rows;
  const byId = (id: string) => rows().find((r) => r.messageIds?.includes(id))!;
  assert.deepEqual([byId("s1").floorSqftMin, byId("s1").lotSqftMin], [2500, 10890], "read from the text");
  assert.deepEqual([byId("s2").floorSqftMin, byId("s2").lotSqftMin], [1800, 7000], "a stored figure is kept");
  // An older db has no size columns and an older schema stamp: opening it adds them (once) and rebuilds.
  const db = new DatabaseSync(join(root, "search.db"));
  for (const t of ["supply", "demand", "needs_explanation"]) for (const c of ["floor_sqft_min", "floor_sqft_max", "lot_sqft_min", "lot_sqft_max"]) db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
  db.exec("UPDATE meta SET value = '5|old' WHERE key = 'fingerprint'");
  db.close();
  assert.equal(rows().length, 2);
  assert.ok(rows().some((r) => r.lotSqftMin === 10890));
  assert.equal(rows().length, 2, "a second open changes nothing");
  void SearchStore;
});

/* ---------------- Auto-Match: the lot part ---------------- */

const NOW = new Date("2026-11-14T12:00:00.000Z");
const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "a1", area: "Maraval", beds: 3, budget: 2_500_000, currency: "TTD", type: "house", listingType: "sale", lastSeenAt: NOW.toISOString(), ...over,
});
const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1", title: "3 bed house, Maraval", listingType: "sale", area: "Maraval", price: 2_400_000, currency: "TTD", beds: 3, baths: 2, agentId: 7, status: "active", url: "https://1on1realtors.com/property/x-1", ...over,
});
const score = (ask: Partial<AutomatchAsk>, l: Partial<Listing>, rel: "same" | "nearby" = "same") => scorePair(ASK(ask), LISTING(l), { areaRelation: rel, now: NOW });
const MIN_10K = { min: 10_000, max: null };

test("the lot weighs the same as price, and the band is price's", () => {
  assert.equal(LOT_WEIGHT, WEIGHT.price);
  assert.equal(LOT_BAND, 0.2);
  assert.equal(BASE_POINTS, WEIGHT.price + WEIGHT.area + WEIGHT.beds + WEIGHT.saleRent + WEIGHT.kind + 15);
});

test("band edges: at or over the ask is full, linear down to 0 at 20% short, a range falls away past either end", () => {
  assert.equal(lotFit(MIN_10K, 10_000)?.points, 25);
  assert.equal(lotFit(MIN_10K, 50_000)?.points, 25, "bigger than a minimum is still full");
  assert.equal(lotFit(MIN_10K, 9_000)?.points, 12.5);
  assert.equal(lotFit(MIN_10K, 8_000)?.points, 0);
  assert.equal(lotFit(MIN_10K, 4_000)?.points, 0);
  assert.ok(Math.abs((lotFit(MIN_10K, 9_999)?.points ?? 0) - 25) < 0.02);
  const range = { min: 10_000, max: 20_000 };
  assert.equal(lotFit(range, 15_000)?.points, 25);
  assert.equal(lotFit(range, 20_000)?.points, 25);
  assert.equal(lotFit(range, 22_000)?.points, 12.5);
  assert.equal(lotFit(range, 24_000)?.points, 0);
  assert.equal(lotFit(range, 9_000)?.points, 12.5);
  const max = { min: null, max: 43_560 };
  assert.equal(lotFit(max, 20_000)?.points, 25);
  assert.equal(lotFit(max, 52_272)?.points, 0);
  assert.match(lotFit(MIN_10K, 9_000)?.text ?? "", /10% under/);
});

test("a missing lot on either side is not compared: no points, no penalty, the score is unchanged", () => {
  const plain = score({}, {});
  assert.equal(plain.parts.lot, undefined);
  assert.equal(plain.score, 100);
  for (const [a, l] of [[{ lot: MIN_10K }, {}], [{}, { lotSqft: 9_000 }], [{ lot: { min: null, max: null } }, { lotSqft: 9_000 }], [{ lot: MIN_10K }, { lotSqft: null }]] as const) {
    const s = score(a, l);
    assert.equal(s.parts.lot, undefined);
    assert.equal(s.score, plain.score);
    assert.equal(s.reason, plain.reason);
  }
});

test("with both lots known the total is scaled back to 100, so a full lot never lifts a weak pair", () => {
  const full = score({ lot: MIN_10K }, { lotSqft: 12_000 });
  assert.equal(full.parts.lot, 25);
  assert.equal(full.score, 100);
  assert.match(full.reason, /lot meets the 10,000 sq ft or more asked/);
  assert.equal(score({ lot: MIN_10K }, { lotSqft: 9_000 }).score, 90);
  assert.equal(score({ lot: MIN_10K }, { lotSqft: 5_000 }).score, 80);
  // A pair worth 73 without lot data (fair): a matching lot makes it 78 (strong), a lot far too small 58 (still fair). The 75 and 50 lines keep their meaning.
  const p73 = { price: 25, area: 15, beds: 20, saleRent: 5, kind: 5, recency: 3 };
  assert.equal(totalScore(p73), 73);
  assert.equal(totalScore({ ...p73, lot: 25 }), 78);
  assert.equal(totalScore({ ...p73, lot: 0 }), 58);
  assert.ok(score({ lot: MIN_10K }, { lotSqft: 4_000 }).score < score({}, {}).score, "a short lot lowers a pair, never raises it");
  assert.equal(totalScore({ price: 25, area: 30, beds: 20, saleRent: 5, kind: 5, recency: 15, lot: 25 }), 100);
  assert.equal(totalScore({ price: 25, area: 30, beds: 20, saleRent: 5, kind: 5, recency: 15 }), 100);
  assert.equal(totalScore({ price: 0, area: 15, beds: 20, saleRent: 5, kind: 5, recency: 3, lot: 25 }), 58);
  assert.equal(bandOf(78), "strong");
  assert.equal(bandOf(50), "fair");
});

test("askOf passes the lot through only when the row states one", () => {
  const d: DemandRow = { id: "d1", area: "Maraval", development: null, beds: 3, price: 2_500_000, currency: "TTD", type: "house", listingType: "sale", lastSentAt: NOW.toISOString(), originalText: "Looking for a 3 bed house in Maraval, 1 acre, budget 2.5m" };
  assert.equal(askOf(d)?.lot, undefined);
  assert.deepEqual(askOf({ ...d, lotSqftMin: 43_560, lotSqftMax: null })?.lot, { min: 43_560, max: null });
  assert.deepEqual(askOf({ ...d, lotSqftMax: 43_560 })?.lot, { min: null, max: 43_560 });
});

/* ---------------- CRM read: a CRM without the structured lot columns still lists everything ---------------- */

test("the CRM read asks for lot_size_value and lot_size_unit, and falls back without them when the CRM refuses", async () => {
  const BASE = "https://exampleproj.supabase.co";
  const props = [{ id: 1, title: "Arima lot", price: 300000, currency: "TTD", listing_type: "sale", property_type: "Land", city: "Arima", status: "active", lot_size: "1 acre", lot_size_value: 2, lot_size_unit: "acres" }];
  const run = async (hasLotColumns: boolean) => {
    const selects: string[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/auth/v1/token")) return Response.json({ access_token: "t", expires_in: 3600 });
      const u = new URL(url);
      assert.equal((init?.method ?? "GET").toUpperCase(), "GET");
      const table = u.pathname.split("/").pop() ?? "";
      if (table === "properties") {
        const sel = u.searchParams.get("select") ?? "";
        selects.push(sel);
        if (!hasLotColumns && sel.includes("lot_size_value")) return new Response("column does not exist", { status: 400 });
        const rows = props.map((p) => (sel.includes("lot_size_value") ? p : { ...p, lot_size_value: undefined, lot_size_unit: undefined }));
        return Response.json(rows);
      }
      return Response.json([]);
    }) as typeof fetch;
    const src = crmSourceFromEnv({ ONEON1_CRM_URL: BASE, ONEON1_CRM_ANON_KEY: "k", ONEON1_CRM_BOT_EMAIL: "b@example.com", ONEON1_CRM_BOT_PASSWORD: "p" }, fetcher);
    const listings = await src.listings();
    return { listings, selects };
  };
  const withCols = await run(true);
  assert.equal(withCols.listings[0].lotSqft, 87_120, "the structured figure and unit win over the legacy text");
  assert.ok(withCols.selects[0].includes("lot_size_value") && withCols.selects[0].includes("lot_size_unit"));
  const without = await run(false);
  assert.equal(without.listings.length, 1, "the listing is still there");
  assert.equal(without.listings[0].lotSqft, 43_560, "the legacy lot_size text is read instead");
  // Every richer tier is refused (lot_size_value is in each), so the last read is the plain list.
  assert.ok(without.selects.length === 4 && !without.selects[3].includes("lot_size_value"));
});
