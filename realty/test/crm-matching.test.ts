import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SAMPLE_CHAT, SAMPLE_MESSAGES, sampleEnvelope } from "../fixtures/whatsapp-samples.ts";
import { ExactAreaFallback, MemoryAreaResolver } from "../flow/areas.ts";
import { CRM_UNREACHABLE_TEXT, liveCrmSeam, NOT_CONNECTED, toMatchListing } from "../flow/crm-seam.ts";
import { PUBLIC_SITE_ORIGIN } from "../flow/live-crm.ts";
import { liveDesk, matchOurListings, type LiveEntry, type LiveRequest } from "../flow/live-match.ts";
import { recommendationsFor } from "../flow/recommendations.ts";
import type { Listing } from "../flow/source.ts";
import { crmSeamFromEnv } from "../node/crm-shared.ts";
import { handleWebhook, setConsent } from "../node/periskope-intake.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";
import { fakeCaller } from "./desk-fakes.ts";

/**
 * Our own CRM listings in live matching: the read-only CRM seam (sign-in, GETs only, fail closed), the matching rules
 * for our listings, the holder on each match, and who sees what on the desk. A fake Supabase only; dummy credentials.
 */

const ENV = {
  ONEON1_CRM_URL: "https://exampleproj.supabase.co",
  ONEON1_CRM_ANON_KEY: "dummy-anon",
  ONEON1_CRM_BOT_EMAIL: "bot@example.com",
  ONEON1_CRM_BOT_PASSWORD: "dummy-password",
  ONEON1_CRM_WRITES: "1", // must make no difference: nothing here writes
};
const TOKEN_URL = "https://exampleproj.supabase.co/auth/v1/token?grant_type=password";

const TABLES: Record<string, Record<string, unknown>[]> = {
  agents: [
    { id: 7, name: "Dana Holder", email: "Dana@1on1.example", phone: "868 555 0107" },
    { id: 8, name: "Eli Nophone", email: "eli@1on1.example", phone: null },
  ],
  properties: [
    { id: 201, title: "Westmoorings 2-bed apartment", price: "8500", currency: "TTD", listing_type: "for-rent", city: "Westmoorings", property_type: "Residential", bedrooms: 2, status: "active", url: null, slug: "westmoorings-2bed-residential-for-rent-201" },
    { id: 202, title: "Diego Martin townhouse", price: 1700000, currency: "TTD", listing_type: "for-sale", city: "Diego Martin", property_type: "Residential", bedrooms: 3, status: "active", url: "https://1on1realtors.com/listing/202" },
  ],
  property_agents: [{ property_id: 201, agent_id: 7 }],
};

function fakeSupabase(o: { authStatus?: number } = {}) {
  const calls: { method: string; url: string }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    if (url === TOKEN_URL && method === "POST") return o.authStatus ? new Response("{}", { status: o.authStatus }) : Response.json({ access_token: "t", expires_in: 3600 });
    const m = new URL(url).pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (!m || method !== "GET") return new Response("nope", { status: 405 });
    return Response.json(TABLES[m[1]] ?? []);
  }) as typeof fetch;
  return { fetcher, calls };
}

const listing = (over: Partial<Listing>): Listing => ({
  id: "1", title: "A listing", listingType: "rent", area: "Westmoorings", price: 9000, currency: "TTD", beds: 2, baths: 1, agentId: 7, status: "active", url: "https://1on1realtors.com/property/a", ...over,
});
const RENT: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: null, priceMax: 9000, currency: "TTD", monthly: true };
const AREAS = new MemoryAreaResolver([
  { name: "Westmoorings", region: "North West", neighbours: ["Glencoe", "Diego Martin"] },
  { name: "Glencoe", region: "North West", neighbours: ["Westmoorings"] },
  { name: "Diego Martin", region: "North West", neighbours: ["Westmoorings"] },
  { name: "Maraval", region: "North West" },
  { name: "Chaguanas", region: "Central" },
]);

test("the CRM seam reads listings and agents with GETs only, signs in once, and links slug-only rows to 1on1realtors.com", async () => {
  const { fetcher, calls } = fakeSupabase();
  const seam = crmSeamFromEnv(ENV, fetcher);
  assert.equal(seam.connected, true);
  const l = await seam.listings();
  assert.ok(l.status === "ok");
  assert.equal(l.listings.length, 2);
  assert.equal(l.listings.find((x) => x.id === "201")?.url, `${PUBLIC_SITE_ORIGIN}/property/westmoorings-2bed-residential-for-rent-201`);
  assert.equal(l.listings.find((x) => x.id === "202")?.url, "https://1on1realtors.com/listing/202");
  assert.equal(l.listings.find((x) => x.id === "201")?.agentId, 7);
  assert.equal(l.listings.find((x) => x.id === "202")?.agentId, 0, "no property_agents row: no holder");
  assert.deepEqual(await seam.agents(), [
    { id: 7, name: "Dana Holder", email: "dana@1on1.example", phone: "+18685550107" },
    { id: 8, name: "Eli Nophone", email: "eli@1on1.example", phone: null },
  ]);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "one sign-in, the session is reused");
  for (const c of calls) assert.ok(c.method === "GET" || c.url === TOKEN_URL, `${c.method} ${c.url}`);
});

test("fail closed: a CRM that refuses sign-in is 'not connected' with no agents, never a throw; no settings is NOT_CONNECTED", async () => {
  const seam = crmSeamFromEnv(ENV, fakeSupabase({ authStatus: 500 }).fetcher);
  assert.deepEqual(await seam.listings(), { status: "not-connected", text: CRM_UNREACHABLE_TEXT });
  assert.deepEqual(await seam.agents(), []);
  assert.equal(crmSeamFromEnv({}), NOT_CONNECTED);
  const broken = liveCrmSeam({ listings: () => Promise.reject(new Error("down")), agents: () => Promise.reject(new Error("down")) });
  assert.equal((await broken.listings()).status, "not-connected");
  assert.deepEqual(await broken.agents(), []);
});

test("our listings match by the co-broke rules: rent vs sale, same or nearby area, price within 20%, beds (no fewer than asked, at most one more), kind of place", async () => {
  const listings = [
    listing({ id: "same", price: 8500 }),
    listing({ id: "near", area: "Glencoe", price: 10_500, beds: 3 }),
    listing({ id: "region-only", area: "Maraval" }),
    listing({ id: "other-island", area: "Chaguanas" }),
    listing({ id: "too-dear", price: 11_000 }),
    listing({ id: "usd", currency: "USD", price: 2000 }),
    listing({ id: "sale", listingType: "sale" }),
    listing({ id: "beds", beds: 4 }),
    listing({ id: "land", propertyKind: "land" }),
    listing({ id: "sold", status: "sold" }),
    listing({ id: "unheld", price: 7500, agentId: 0 }),
    listing({ id: "too-cheap", price: 1800 }),
    listing({ id: "storage-filed-as-home", title: "Storage Units, Westmoorings - For Rent", price: 9000 }),
  ];
  const got = await matchOurListings(RENT, listings, AREAS);
  assert.deepEqual(got.map((m) => m.title && m.reason && m.source), got.map(() => "1on1 Realtors"));
  assert.equal(got.length, 3);
  assert.match(got[0].reason ?? "", /^in Westmoorings, TT\$8,500 for a TT\$9,000 budget, 2 bed, our listing$/);
  assert.match(got[1].reason ?? "", /^in Westmoorings, TT\$7,500/);
  assert.match(got[2].reason ?? "", /^Glencoe, near Westmoorings, TT\$10,500 for a TT\$9,000 budget, 3 bed/);
  assert.deepEqual(got.map((m) => m.holder), [7, null, 7], "same area first, closest to the budget first; holder kept, null with no agent");
  assert.equal(got[0].price, "TT$8,500");
  assert.doesNotMatch(JSON.stringify(got), /score|grade/);
  assert.deepEqual(await matchOurListings({ ...RENT, intent: null }, listings, AREAS), []);
  assert.deepEqual(await matchOurListings({ ...RENT, area: null }, listings, AREAS), []);
  // With no area directory, only the same name matches.
  assert.equal((await matchOurListings(RENT, listings, new ExactAreaFallback())).length, 2);
  // A single figure is both ends of the band; a range widens it by 20% each side; a least alone is an unknown budget (no price check).
  const band = async (r: Partial<LiveRequest>) => (await matchOurListings({ ...RENT, ...r }, listings, AREAS)).map((m) => m.price);
  assert.deepEqual(await band({ priceMax: null, priceMin: 9000 }), ["TT$8,500", "TT$7,500", "TT$11,000", "US$2,000 ≈ TT$13,560", "TT$1,800"]);
  assert.deepEqual(await band({ priceMin: 2000, priceMax: 9000 }), ["TT$8,500", "TT$7,500", "TT$1,800", "TT$10,500"]);
  // No budget: price can't be checked, so the five closest by area, cheapest first in TT$. US$2,000 is TT$13,560 at the fixed rate.
  assert.deepEqual(await band({ priceMin: null, priceMax: null }), ["TT$1,800", "TT$7,500", "TT$8,500", "TT$11,000", "US$2,000 ≈ TT$13,560"]);
});

function world(ours: { listings: () => Promise<Listing[]> } | null) {
  const root = mkdtempSync(join(tmpdir(), "crm-match-"));
  const KEY = "k";
  const opts = { root, env: { PERISKOPE_SIGNING_KEY: KEY, PERISKOPE_ALLOWED_CHAT_IDS: SAMPLE_CHAT }, now: () => new Date("2026-11-14T04:00:00Z"), crm: null, ours, market: fakeCaller({ match_buyer: { matches: [] } }).caller, fetch: (async () => { throw new Error("no network"); }) as typeof fetch };
  const post = (payload: unknown) => {
    const raw = Buffer.from(JSON.stringify(payload));
    return handleWebhook(raw, createHmac("sha256", KEY).update(raw).digest("hex"), opts);
  };
  const consent = () => setConsent({ chatId: SAMPLE_CHAT, groupName: "g", noticePostedAt: "2026-11-01T00:00:00Z", adminOkBy: "Office admin", adminOkAt: "2026-11-01T00:00:00Z", active: true }, opts);
  return { post, consent, store: () => new PeriskopeStore(root) };
}

test("on arrival a WhatsApp request is matched against our CRM listings too, each match with its holder", async () => {
  const w = world({ listings: async () => [listing({ id: "201", title: "Westmoorings 2-bed apartment", price: 8500 })] });
  await w.consent();
  const r = await w.post(sampleEnvelope(SAMPLE_MESSAGES[0]));
  assert.equal(r.body.ours, 1);
  const [row] = w.store().live();
  assert.equal(row.ours?.[0].title, "Westmoorings 2-bed apartment");
  assert.equal(row.ours?.[0].holder, 7);
});

test("fail closed on arrival: our listings unreadable means no matches of ours, and the request is still taken", async () => {
  const w = world({ listings: () => Promise.reject(new Error("CRM down")) });
  await w.consent();
  const r = await w.post(sampleEnvelope(SAMPLE_MESSAGES[0]));
  assert.equal(r.status, 200);
  assert.equal(r.body.ours, 0);
  assert.equal(w.store().live().length, 1);
});

test("the desk: the holder gets the match on their listing; the requester gets theirs; unheld and unassigned are owners only", () => {
  const mk = (id: string, phone: string, ours: { holder: number | null }[]): LiveEntry => ({
    messageId: id, requestId: requestIdOf(id), senderPhone: phone, receivedAt: "2026-11-14T03:00:00Z", request: RENT, status: "matched", matches: [],
    ours: ours.map((o, i) => ({ title: `${id}-ours-${i}`, url: null, area: "Westmoorings", price: null, beds: 2, source: "1on1 Realtors", reason: "r", holder: o.holder })),
  });
  const rows = [
    mk("from-outside", "+18685550199", [{ holder: 7 }, { holder: null }]),
    mk("from-eli", "+18685550108", [{ holder: 7 }]),
  ];
  const agents = [
    { id: 7, email: "dana@1on1.example", phone: "+18685550107" },
    { id: 8, email: "eli@1on1.example", phone: "+18685550108" },
  ];
  const dana = liveDesk({ email: "dana@1on1.example", owner: false, agents, rows });
  assert.deepEqual(dana.onListings.flatMap((c) => c.ours.map((m) => m.title)), ["from-outside-ours-0", "from-eli-ours-0"]);
  assert.equal(dana.unassigned, null);
  assert.equal(dana.unheld, null);
  assert.doesNotMatch(JSON.stringify(dana), /ours-1|\+1868/, "no unheld match and no phone in a non-owner's view");

  const eli = liveDesk({ email: "eli@1on1.example", owner: false, agents, rows });
  assert.ok(eli.yours.status === "ok" && eli.yours.phoneKnown && eli.yours.cards.length === 1);
  assert.deepEqual(eli.onListings, []);
  assert.doesNotMatch(JSON.stringify(eli), /from-outside/, "an unassigned request never reaches a non-owner");

  const owner = liveDesk({ email: "miles@1on1.example", owner: true, agents, rows });
  assert.equal(owner.unassigned?.length, 1, "only the request from a number that isn't an agent");
  assert.deepEqual(owner.unheld?.flatMap((c) => c.ours.map((m) => m.title)), ["from-outside-ours-1"]);
});

test("the market's requests against our listings: holder_agent_id is sent, an agent sees only their own, owners see all", async () => {
  const listings = [listing({ id: "201" }), listing({ id: "202", agentId: 0, listingType: "sale", propertyKind: "land", price: 0 })].map(toMatchListing);
  assert.deepEqual(listings[0], { id: "oneonone:201", ref: "oneonone:201", title: "A listing", listing_type: "rent", agency: "1on1 Realtors", currency: "TTD", url: "https://1on1realtors.com/property/a", area: "Westmoorings", beds: 2, price: 9000, price_period: "month", holder_agent_id: "7" });
  assert.equal("holder_agent_id" in listings[1], false);
  assert.equal(listings[1].property_type, "land");
  const answer = { matches: [
    { listing_ref: "oneonone:201", reason: "fits", route_to: "7", recommended_contact: { url: "https://1on1realtors.com/property/mine" } },
    { listing_ref: "oneonone:202", reason: "fits", route_to: "unassigned", recommended_contact: { url: "https://1on1realtors.com/property/unheld" } },
    { listing_ref: "oneonone:203", reason: "fits", route_to: "9", recommended_contact: { url: "https://1on1realtors.com/property/someone-elses" } },
  ] };
  const run = async (email: string | null, agentId: number | null) => {
    const f = fakeCaller({ match_requests: answer });
    const recs = await recommendationsFor({ email, owners: ["miles@1on1.example"], listings, agentId, requests: { status: "ok", rows: [] }, caller: f.caller });
    return { items: recs.listings.status === "ok" ? recs.listings.items.map((i) => i.url?.split("/").pop()) : recs.listings.status, f };
  };
  assert.deepEqual((await run("dana@1on1.example", 7)).items, ["mine"]);
  assert.deepEqual((await run("miles@1on1.example", null)).items, ["mine", "unheld", "someone-elses"]);
  const nobody = await run("temp@1on1.example", null);
  assert.deepEqual(nobody.items, []);
  assert.equal(nobody.f.calls.length, 0, "not an agent or owner: the market isn't asked");
  const sent = (await run("dana@1on1.example", 7)).f.calls[0].args.listings as Record<string, unknown>[];
  assert.equal(sent.length, 2);
});

test("the session is refreshed when it is about to expire", async () => {
  let n = 0;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === TOKEN_URL && init?.method === "POST") {
      n += 1;
      return Response.json({ access_token: `t${n}`, expires_in: 30 }); // under the one-minute margin: never reused
    }
    return Response.json([]);
  }) as typeof fetch;
  const seam = crmSeamFromEnv(ENV, fetcher);
  await seam.agents();
  await seam.agents();
  assert.equal(n, 2);
});

test("a Central locations request matches our listings in any of the eight central areas, not elsewhere", async () => {
  const areas = new MemoryAreaResolver([
    { name: "Port of Spain", region: "Port of Spain", neighbours: ["Belmont"] },
    { name: "St. Clair", region: "Port of Spain", neighbours: ["Woodbrook"] },
    { name: "Woodbrook", region: "Port of Spain", neighbours: ["St. Clair"] },
    { name: "Newtown", region: "Port of Spain" },
    { name: "Belmont", region: "Port of Spain", neighbours: ["Port of Spain"] },
    { name: "St. James", region: "Port of Spain" },
    { name: "Maraval", region: "North West" },
    { name: "Cascade", region: "Port of Spain" },
    { name: "San Fernando", region: "South" },
  ]);
  const req: LiveRequest = { intent: "buy", area: "Central locations", beds: 1, propertyType: "apartment", priceMin: null, priceMax: 1_000_000, currency: "TTD", monthly: false };
  const listings = [
    listing({ id: "wb", title: "Woodbrook 2-bed apartment", listingType: "sale", area: "Woodbrook", price: 995_000, beds: 2 }),
    listing({ id: "pos", title: "POS 1-bed apartment", listingType: "sale", area: "Port of Spain", price: 900_000, beds: 1 }),
    listing({ id: "sf", title: "San Fernando 2-bed apartment", listingType: "sale", area: "San Fernando", price: 995_000, beds: 2 }),
  ];
  const got = await matchOurListings(req, listings, areas);
  // Same-area first, then closest to the TT$1M budget: Woodbrook at 995k, then POS at 900k. San Fernando is out.
  assert.deepEqual(got.map((m) => m.title), ["Woodbrook 2-bed apartment", "POS 1-bed apartment"]);
});

test("a North East brief and a Central brief take their own regions, and never a Newtown or Picton Street listing", async () => {
  const areas = new MemoryAreaResolver([
    { name: "Sangre Grande", region: "North East", neighbours: [] },
    { name: "Chaguanas", region: "Central", neighbours: [] },
    { name: "Newtown", region: "North West", neighbours: [] },
  ]);
  const sale = (over: Partial<Listing>) => listing({ listingType: "sale", price: 900_000, beds: 3, ...over });
  const listings = [
    sale({ id: "newtown", title: "Picton Street flat", area: "Newtown" }),
    sale({ id: "sangre", title: "Sangre Grande flat", area: "Sangre Grande" }),
    sale({ id: "chag", title: "Chaguanas flat", area: "Chaguanas" }),
  ];
  const brief = (area: string): LiveRequest => ({ intent: "buy", area, beds: 3, propertyType: "apartment", priceMin: null, priceMax: 1_000_000, currency: "TTD", monthly: false });
  assert.deepEqual((await matchOurListings(brief("North East"), listings, areas)).map((m) => m.title), ["Sangre Grande flat"]);
  assert.deepEqual((await matchOurListings(brief("Central"), listings, areas)).map((m) => m.title), ["Chaguanas flat"]);
  // Newtown is in the Port of Spain group ("Central locations"), but not in the Central region: the two are different asks.
  assert.deepEqual((await matchOurListings(brief("Central locations"), listings, areas)).map((m) => m.title), ["Picton Street flat"]);
});

test("named developments match the parent and listed neighbours, and a West Hills request does not include Glencoe", async () => {
  const areas = new MemoryAreaResolver([
    { name: "Westmoorings", region: "North West", neighbours: ["Glencoe", "Diego Martin", "Goodwood Park"] },
    { name: "Petit Valley", region: "North West", neighbours: ["Diego Martin", "Glencoe", "Westmoorings"] },
    { name: "Diego Martin", region: "North West", neighbours: ["Westmoorings", "Petit Valley"] },
    { name: "Glencoe", region: "North West", neighbours: ["Westmoorings", "Petit Valley"] },
    { name: "Carenage", region: "North West", neighbours: ["Westmoorings"] },
    { name: "Goodwood Park", region: "North West", neighbours: ["Westmoorings"] },
    { name: "Woodbrook", region: "Port of Spain" },
  ]);

  const lorraine: LiveRequest = { intent: "rent", area: "La Fontaine", beds: null, propertyType: "apartment", priceMin: null, priceMax: 20_000, currency: "TTD", monthly: true };
  const westListings = [
    listing({ id: "lf", title: "La Fontaine, Columbus Circle", area: "Westmoorings", price: 18_000, beds: 3 }),
    listing({ id: "wm", title: "Westmoorings 2-bed apartment", area: "Westmoorings", price: 17_000, beds: 2 }),
    listing({ id: "vk", title: "Victoria Keyes, Diego Martin", area: "Diego Martin", price: 11_500, beds: 3 }),
    listing({ id: "wb", title: "One Woodbrook Place 3 bed", area: "Woodbrook", price: 20_000, beds: 3 }),
  ];
  const lorraineHits = await matchOurListings(lorraine, westListings, areas);
  assert.deepEqual(lorraineHits.map((m) => m.title), ["La Fontaine, Columbus Circle", "Westmoorings 2-bed apartment"]);
  assert.equal(lorraineHits[0].reason?.startsWith("in "), true, "the named development is same-area");
  assert.match(lorraineHits[1].reason ?? "", /near La Fontaine/, "the parent area is a neighbour");

  const leanna: LiveRequest = { intent: "rent", area: "West Hills", beds: 3, propertyType: "apartment", priceMin: 7000, priceMax: 7500, currency: "TTD", monthly: true };
  const hillListings = [
    listing({ id: "wh-rent", title: "West Hills building 10", area: "Petit Valley", price: 7500, beds: 3 }),
    listing({ id: "pv", title: "Petit Valley 3-bed apartment", area: "Petit Valley", price: 8000, beds: 3 }),
    listing({ id: "dm", title: "Victoria Keyes, Diego Martin", area: "Diego Martin", price: 11_500, beds: 3 }),
    listing({ id: "gl", title: "NEWBURY HILL EXTENSION", area: "Glencoe", price: 8500, beds: 3 }),
    listing({ id: "wh-sale", title: "WEST HILLS, PETIT VALLEY 3BR Apartment For Sale", area: "Petit Valley", listingType: "sale", price: 1_750_000, beds: 3 }),
  ];
  const leannaHits = await matchOurListings(leanna, hillListings, areas);
  assert.deepEqual(leannaHits.map((m) => m.title), ["West Hills building 10", "Petit Valley 3-bed apartment"]);
  assert.ok(leannaHits[0].reason?.startsWith("in "), "the development itself is same-area");
  assert.match(leannaHits[1].reason ?? "", /near West Hills/);
  assert.ok(!leannaHits.some((m) => /Glencoe|NEWBURY/i.test(m.title) || m.area === "Glencoe"), "Glencoe stays out until Miles confirms");
});
