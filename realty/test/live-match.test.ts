import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SAMPLE_CHAT, SAMPLE_MESSAGES, sampleEnvelope } from "../fixtures/whatsapp-samples.ts";
import { NOT_CONNECTED } from "../flow/crm-seam.ts";
import { digestOf, fitsOurListing, liveBuyerArgs, liveDesk, liveRequestOf, matchOnArrival, PRICE_BAND, requestLabel, type LiveRequest } from "../flow/live-match.ts";
import { ttdValue } from "../flow/fx.ts";
import type { Listing } from "../flow/source.ts";
import { interpret } from "../flow/periskope.ts";
import { parseMatch, slugTitle } from "../flow/recommendations.ts";
import { GATE_COOKIE, gateConfig, makeSession } from "../../lib/gate.ts";
import { handleWebhook, optOutSender, ownerAccess, purgeExpiredPeriskope, setConsent } from "../node/periskope-intake.ts";
import { staffDigest } from "../node/requests.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { replaySamples } from "../node/replay.ts";
import { fakeCaller } from "./desk-fakes.ts";

const KEY = "test-signing-key";
const NOW = new Date("2026-11-13T20:00:00.000Z");
/** A complete login-gate config (the gate is on): the owner checks need one. */
const GATE_ENV = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example" };

/** A match_buyer hit the way the market sends one, with a score and a contact's phone that must not reach the view. */
const HIT = {
  listing_ref: "terracaribbean:123",
  title: "2 bed apartment, Westmoorings",
  url: "https://example.com/listing/123",
  area: "Westmoorings",
  price: 8500,
  currency: "TTD",
  beds: 2,
  score: 0.91,
  grade: "A",
  reason: "Same area; TT$8,500 fits up to TT$9,000; 2 bed. Call +1 868 555 0199",
  route_to: "unassigned",
  recommended_contact: { agency: "Example Realty", phone: "+1 868 555 0199", url: "https://example.com/agent" },
};

function world(market = fakeCaller({ match_buyer: { matches: [HIT] } })) {
  const root = mkdtempSync(join(tmpdir(), "live-match-"));
  const opts = { root, env: { PERISKOPE_SIGNING_KEY: KEY, PERISKOPE_ALLOWED_CHAT_IDS: SAMPLE_CHAT }, now: () => NOW, crm: null, market: market.caller, fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch };
  const post = (payload: unknown) => {
    const raw = Buffer.from(JSON.stringify(payload));
    return handleWebhook(raw, createHmac("sha256", KEY).update(raw).digest("hex"), opts);
  };
  const consent = () => setConsent({ chatId: SAMPLE_CHAT, groupName: "1on1 agents", noticePostedAt: "2026-11-01T12:00:00Z", adminOkBy: "Office admin", adminOkAt: "2026-11-02T12:00:00Z", active: true }, opts);
  return { root, opts, post, consent, market, store: () => new PeriskopeStore(root) };
}

const sample = (id: string) => SAMPLE_MESSAGES.find((m) => m.id === id)!;

test("the samples parse the way agents write them: Westmoorings rent, Diego Martin buy, Chaguanas townhouse, a listing and chatter", () => {
  for (const m of SAMPLE_MESSAGES) assert.equal(interpret(m.body).kind, m.expect, m.id);
  const r = liveRequestOf(interpret(sample("sample-westmoorings-rent").body).facts);
  assert.deepEqual(r, { intent: "rent", area: "Westmoorings", beds: 2, bedsMax: null, propertyType: "apartment", priceMin: null, priceMax: 9000, currency: "TTD", monthly: true });
  assert.equal(requestLabel(r), "rent · 2 bed apartment · Westmoorings · up to TT$9,000 a month");
  const d = liveRequestOf(interpret(sample("sample-diego-martin-buy").body).facts);
  assert.equal(d.intent, "buy");
  assert.equal(d.area, "Diego Martin");
  assert.equal(d.priceMax, 1_800_000);
});

test("match_buyer gets only the fields the request has, with the market's property types", () => {
  const args = liveBuyerArgs({ intent: "buy", area: "Chaguanas", beds: 3, propertyType: "condo", priceMin: null, priceMax: 1_200_000, currency: "TTD", monthly: false }, "m-1", "2026-11-13T20:00:00.000Z");
  assert.deepEqual(args, { buyer: { intent: "buy", ref: "m-1", posted_at: "2026-11-13T20:00:00.000Z", area: "Chaguanas", price_max: 1_200_000, currency: "TTD", beds_min: 3, property_type: "apartment" }, limit: 5 });
});

test("matching never throws: no intent, no market, a failure and a timeout are statuses, and scores never reach a match", async () => {
  const r = liveRequestOf(interpret(sample("sample-westmoorings-rent").body).facts);
  assert.equal((await matchOnArrival({ ...r, intent: null }, "m", "t", fakeCaller().caller)).status, "no-intent");
  assert.equal((await matchOnArrival(r, "m", "t", null)).status, "not-configured");
  assert.equal((await matchOnArrival(r, "m", "t", fakeCaller({ match_buyer: new Error("down") }).caller)).status, "unavailable");
  const slow = Object.assign(new Error("slow"), { name: "TimeoutError" });
  assert.equal((await matchOnArrival(r, "m", "t", fakeCaller({ match_buyer: slow }).caller)).status, "timeout");
  const ok = await matchOnArrival(r, "m", "t", fakeCaller({ match_buyer: { matches: [HIT] } }).caller);
  assert.equal(ok.status, "matched");
  assert.equal(ok.matches.length, 1);
  assert.equal(ok.matches[0].title, "2 bed apartment, Westmoorings");
  assert.doesNotMatch(JSON.stringify(ok.matches), /0\.91|"grade"|"score"|555 0199/);
  assert.match(ok.matches[0].reason ?? "", /\[number removed\]/);
});

test("with no CRM a WhatsApp buyer request is stored and matched on arrival, without the message text", async () => {
  const w = world();
  await w.consent();
  const r = await w.post(sampleEnvelope(sample("sample-westmoorings-rent")));
  assert.equal(r.status, 200);
  assert.equal(r.body.result, "buyer request stored (no CRM: not routed)");
  assert.equal(r.body.matching, "matched");
  assert.equal(r.body.matches, 1);
  const [row] = w.store().live();
  assert.equal(row.messageId, "sample-westmoorings-rent");
  assert.equal(row.senderPhone, "+18685550101");
  assert.equal(row.status, "matched");
  assert.equal(row.request.area, "Westmoorings");
  assert.equal(row.matches[0].area, "Westmoorings");
  assert.doesNotMatch(JSON.stringify(row), /Good morning|furnished/i);
  assert.deepEqual(w.market.tools(), ["match_buyer"]);
  assert.equal(w.store().leads().length, 0, "no CRM: no lead-flow lead");
});

test("a second delivery of the same message id is not stored or matched again", async () => {
  const w = world();
  await w.consent();
  await w.post(sampleEnvelope(sample("sample-chaguanas-townhouse")));
  const again = await w.post(sampleEnvelope(sample("sample-chaguanas-townhouse")));
  assert.equal(again.body.result, "ignored: already seen");
  assert.equal(w.store().live().length, 1);
  assert.equal(w.market.calls.length, 1);
});

test("a market failure still takes the request (200, marked seen) with the failure recorded", async () => {
  const w = world(fakeCaller({ match_buyer: new Error("down") }));
  await w.consent();
  const r = await w.post(sampleEnvelope(sample("sample-diego-martin-buy")));
  assert.equal(r.status, 200);
  assert.equal(r.body.matching, "unavailable");
  assert.equal(w.store().live()[0].status, "unavailable");
  assert.ok(w.store().isSeen("sample-diego-martin-buy"));
});

test("listings and chatter are not matched; with no signing key the webhook is 503 and stores nothing", async () => {
  const w = world();
  await w.consent();
  await w.post(sampleEnvelope(sample("sample-maraval-listing")));
  await w.post(sampleEnvelope(sample("sample-chatter")));
  assert.equal(w.store().live().length, 0);
  assert.equal(w.market.calls.length, 0);
  const raw = Buffer.from(JSON.stringify(sampleEnvelope(sample("sample-westmoorings-rent"))));
  const r = await handleWebhook(raw, "anything", { ...w.opts, env: {} });
  assert.equal(r.status, 503);
  assert.equal(w.store().live().length, 0);
});

test("opt-out and the retention purge remove live requests with the sender's other records", async () => {
  const w = world();
  await w.consent();
  await w.post(sampleEnvelope(sample("sample-westmoorings-rent")));
  await w.post(sampleEnvelope(sample("sample-chaguanas-townhouse")));
  await optOutSender("+18685550101", w.opts);
  assert.deepEqual(w.store().live().map((r) => r.messageId), ["sample-chaguanas-townhouse"]);
  purgeExpiredPeriskope(w.store(), new Date(NOW.getTime() + 61 * 86_400_000), {});
  assert.equal(w.store().live().length, 0);
});

test("the replay runs every sample through the signed webhook into a throwaway store and leaves nothing behind", async () => {
  const market = fakeCaller({ match_buyer: { matches: [HIT] } });
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith("bops-replay-")).length;
  const r = await replaySamples({ env: { ONEON1_MARKET_WRITE_URL: "https://ingest.example", ONEON1_MARKET_INGEST_TOKEN: "t" }, market: market.caller, now: () => NOW, fetch: (async () => { throw new Error("must not post to market-ingest"); }) as typeof fetch });
  assert.equal(r.market, "configured");
  assert.equal(r.messages.length, SAMPLE_MESSAGES.length);
  const requests = r.messages.filter((m) => m.expect === "buyer_request");
  assert.equal(requests.length, 3);
  for (const m of requests) {
    assert.equal(m.result, "buyer request stored (no CRM: not routed)");
    assert.equal(m.status, "matched");
    assert.equal(m.matches.length, 1);
  }
  assert.equal(r.messages.find((m) => m.id === "sample-westmoorings-rent")?.label, "rent · 2 bed apartment · Westmoorings · up to TT$9,000 a month");
  assert.match(r.messages.find((m) => m.id === "sample-maraval-listing")!.result, /listing/);
  assert.match(r.messages.find((m) => m.id === "sample-chatter")!.result, /dropped/);
  assert.equal(r.duplicate, "ignored: already seen");
  assert.equal(readdirSync(tmpdir()).filter((f) => f.startsWith("bops-replay-")).length, before);
});

test("the desk's live side: an agent sees only their own requests; unassigned requests are for owners only", async () => {
  const w = world();
  await w.consent();
  for (const m of SAMPLE_MESSAGES) await w.post(sampleEnvelope(m));
  const rows = w.store().live();
  assert.equal(rows.length, 3);
  const agents = [{ id: 7, email: "kerry@1on1.example", phone: "+18685550101" }];

  const agent = liveDesk({ email: "Kerry@1on1.example", owner: false, agents, rows });
  assert.equal(agent.unassigned, null, "staff never get the unassigned list");
  assert.ok(agent.yours.status === "ok");
  assert.deepEqual(agent.yours.cards.map((c) => c.label), ["rent · 2 bed apartment · Westmoorings · up to TT$9,000 a month"]);
  assert.doesNotMatch(JSON.stringify(agent), /555010[23]|Diego Martin|Chaguanas/, "no one else's request in an agent's view");

  const owner = liveDesk({ email: "miles@1on1.example", owner: true, agents, rows });
  assert.deepEqual(owner.yours, { status: "no-agent" });
  assert.deepEqual(owner.unassigned?.map((c) => c.label.split(" · ")[2]).sort(), ["Chaguanas", "Diego Martin"]);
  assert.doesNotMatch(JSON.stringify(owner), /\+1868|sample-/, "cards carry no phone or message id");

  // No CRM: nobody is an agent, so staff see "no-agent" and owners see every request as unassigned.
  assert.deepEqual(liveDesk({ email: "kerry@1on1.example", owner: false, agents: [], rows }), { yours: { status: "no-agent" }, onListings: [], unassigned: null, unheld: null });
  assert.equal(liveDesk({ email: "miles@1on1.example", owner: true, agents: [], rows }).unassigned?.length, 3);
  assert.deepEqual(liveDesk({ email: null, owner: false, agents, rows }).yours, { status: "signed-out" });
});

test("the CRM seam: not connected says so honestly, with no listings and no agents", async () => {
  assert.equal(NOT_CONNECTED.connected, false);
  const l = await NOT_CONNECTED.listings();
  assert.equal(l.status, "not-connected");
  assert.match(l.status === "not-connected" ? l.text : "", /CRM not connected/);
  assert.deepEqual(await NOT_CONNECTED.agents(), []);
});

test("the daily digest counts the last 24 hours; staff read it, only owners get owner: true, and signed out gets nothing", async () => {
  const w = world();
  await w.consent();
  for (const m of SAMPLE_MESSAGES) await w.post(sampleEnvelope(m));
  const d = digestOf(w.store().live(), new Date(NOW.getTime() + 3_600_000));
  assert.equal(d.requests, 3);
  assert.equal(d.withMatches, 3);
  assert.equal(d.noMatches + d.notMatched, 0);
  assert.equal(digestOf(w.store().live(), new Date(NOW.getTime() + 25 * 3_600_000)).requests, 0, "older than a day is out");

  // The login gate is on here: with it off, anyone may see the owners' screens (ownerAllowed).
  const env = { ...GATE_ENV, BOPS_OWNER_EMAILS: "miles@1on1.example, wendy@1on1.example" };
  assert.deepEqual(await staffDigest({ email: null, env, intakeRoot: w.root }), { owner: false }, "signed out: no data");
  const agent = await staffDigest({ email: "kerry@1on1.example", env, intakeRoot: w.root, now: new Date(NOW.getTime() + 60_000) });
  assert.ok("digest" in agent && agent.owner === false && agent.digest.requests === 3, "a signed-in agent reads the same digest, not as an owner");
  const owner = await staffDigest({ email: "wendy@1on1.example", env, intakeRoot: w.root, now: new Date(NOW.getTime() + 60_000) });
  assert.ok("digest" in owner && owner.owner === true && owner.digest.requests === 3 && /CRM not connected/.test(owner.crmText ?? ""));
});

test("the replay endpoint's gate: owners only when sign-in is on, 401 signed out, 403 on the public demo", async () => {
  const env = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", BOPS_OWNER_EMAILS: "miles@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example" };
  const cfg = gateConfig(env);
  assert.ok(cfg && cfg !== "misconfigured", "test gate config is complete");
  const as = async (email: string | null) => {
    const headers: Record<string, string> = email ? { cookie: `${GATE_COOKIE}=${await makeSession(email, cfg)}` } : {};
    return ownerAccess(new Request("https://bops.example/api/realty/replay", { method: "POST", headers }), env);
  };
  assert.equal(await as("miles@1on1.example"), null);
  assert.equal((await as("kerry@1on1.example"))?.status, 403);
  assert.equal((await as(null))?.status, 401);
  assert.equal((await ownerAccess(new Request("https://bops.example/x", { method: "POST" }), { ONEON1_PUBLIC_DEMO: "1" }))?.status, 403);
});

test("a real Match has no title: the listing page's slug is used, then listing_ref for an id-only url", () => {
  assert.equal(slugTitle("https://mybunchofkeys.com/property/modern-3-bedroom-townhouse-for-sale-in-diego-martin-gated-development/"), "Modern 3 bedroom townhouse for sale in diego martin gated development");
  assert.equal(slugTitle("https://www.remax-caribbeanislands.com/002022090047"), null);
  assert.equal(slugTitle("https://example.com/a-b"), null);
  assert.equal(slugTitle(null), null);
  const m = parseMatch({ listing_ref: "remax:002022090047", reason: "in Chaguanas", recommended_contact: { url: "https://www.remax-caribbeanislands.com/002022090047" }, route_to: "unassigned" });
  assert.equal(m?.item.title, "remax:002022090047");
  const n = parseMatch({ listing_ref: "mybunchofkeys:1", reason: "in Westmoorings", recommended_contact: { url: "https://mybunchofkeys.com/property/west-park-villas-townhouse-for-rent/" }, route_to: "unassigned" });
  assert.equal(n?.item.title, "West park villas townhouse for rent");
});

/* ---------------- the price band (PRICE_BAND): 30% either way ---------------- */

const BAND_LISTING = (over: Partial<Listing>): Listing => ({
  id: "band-1",
  title: "Test flat, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9_000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/test-flat-westmoorings",
  ...over,
});

test("the price band is 30% either way: a TTD rent fits 29% under and 29% over, and not 31% under or 31% over; exactly at budget fits", () => {
  assert.equal(PRICE_BAND, 0.3);
  const rent: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: null, priceMax: 9_000, currency: "TTD", monthly: true };
  const rentFits = (price: number) => fitsOurListing(rent, BAND_LISTING({ price }));
  assert.equal(rentFits(9_000), true, "exactly at budget");
  assert.equal(rentFits(8_000), true, "under budget");
  assert.equal(rentFits(6_390), true, "29% under");
  assert.equal(rentFits(6_210), false, "31% under");
  assert.equal(rentFits(11_610), true, "29% over");
  assert.equal(rentFits(11_790), false, "31% over");
});

test("the price band for a TTD sale: 29% under and 29% over fit; 31% under and 31% over do not", () => {
  const sale: LiveRequest = { intent: "buy", area: "Westmoorings", beds: 3, propertyType: "house", priceMin: null, priceMax: 2_000_000, currency: "TTD", monthly: false };
  const saleFits = (price: number) => fitsOurListing(sale, BAND_LISTING({ listingType: "sale", beds: 3, title: "House, Westmoorings", price }));
  assert.equal(saleFits(2_000_000), true, "exactly at budget");
  assert.equal(saleFits(1_420_000), true, "29% under");
  assert.equal(saleFits(1_380_000), false, "31% under");
  assert.equal(saleFits(2_580_000), true, "29% over");
  assert.equal(saleFits(2_620_000), false, "31% over");
});

test("a range budget: 29% under the floor and 29% over the ceiling fit; 31% under the floor and 31% over the ceiling do not", () => {
  const range: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: 8_000, priceMax: 10_000, currency: "TTD", monthly: true };
  const fits = (price: number) => fitsOurListing(range, BAND_LISTING({ price }));
  assert.equal(fits(8_000), true, "the floor");
  assert.equal(fits(10_000), true, "the ceiling");
  assert.equal(fits(5_680), true, "29% under the floor");
  assert.equal(fits(5_520), false, "31% under the floor");
  assert.equal(fits(12_900), true, "29% over the ceiling");
  assert.equal(fits(13_100), false, "31% over the ceiling");
});

test("a USD ask is read in TT$ (its equivalent at the fixed rate): 29% over the equivalent fits, 31% over does not", () => {
  const budgetTtd = ttdValue(300_000, "USD");
  const usd: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, propertyType: "apartment", priceMin: null, priceMax: 300_000, currency: "USD", monthly: true };
  const fits = (price: number) => fitsOurListing(usd, BAND_LISTING({ price, currency: "TTD" }));
  assert.equal(fits(Math.round(budgetTtd)), true, "at the equivalent");
  assert.equal(fits(Math.round(budgetTtd * 1.29)), true, "29% over the equivalent");
  assert.equal(fits(Math.round(budgetTtd * 1.31)), false, "31% over the equivalent");
});

test("a plaza or mall space typed sale never fits a sale ask, but a rent-typed one still fits a rent ask in the same place", () => {
  const sale: LiveRequest = { intent: "buy", area: "Westmoorings", beds: null, propertyType: "commercial", priceMin: null, priceMax: 2_000_000, currency: "TTD", monthly: false };
  const rent: LiveRequest = { intent: "rent", area: "Westmoorings", beds: null, propertyType: "commercial", priceMin: null, priceMax: 20_000, currency: "TTD", monthly: true };
  const plazaSale = BAND_LISTING({ id: "p-sale", title: "Atlantic Plaza - Point Lisas", listingType: "sale", propertyKind: "commercial", price: 1_750_000, beds: 0 });
  assert.equal(fitsOurListing(sale, plazaSale), false, "a plaza typed sale is a rental: not for a sale ask");
  const plazaRent = BAND_LISTING({ id: "p-rent", title: "Atlantic Plaza - Point Lisas", listingType: "rent", propertyKind: "commercial", price: 18_000, beds: 0 });
  assert.equal(fitsOurListing(rent, plazaRent), true, "the same place still fits a rent ask");
  assert.equal(fitsOurListing(rent, { ...plazaSale, listingType: "sale" }), false, "a sale-typed plaza is not a rent listing either");
});

test("a residential 'For Sale' and a commercial sale that is not a plaza still fit a sale ask", () => {
  const residential: LiveRequest = { intent: "buy", area: "Arima", beds: 3, propertyType: "house", priceMin: null, priceMax: 2_000_000, currency: "TTD", monthly: false };
  const mandalay = BAND_LISTING({ id: "mg", title: "Mandalay Gardens, Buena Vista Estate, Arima – For Sale", listingType: "sale", area: "Arima", propertyKind: "residential_sale", price: 1_900_000, beds: 3 });
  assert.equal(fitsOurListing(residential, mandalay), true);

  const commercial: LiveRequest = { intent: "buy", area: "Eccles", beds: null, propertyType: "commercial", priceMin: null, priceMax: 2_000_000, currency: "TTD", monthly: false };
  const distribution = BAND_LISTING({ id: "dc", title: "Eccles, Guyana - Distribution Center for Sale", listingType: "sale", area: "Eccles", propertyKind: "commercial", price: 1_900_000, beds: 0 });
  assert.equal(fitsOurListing(commercial, distribution), true);
});
