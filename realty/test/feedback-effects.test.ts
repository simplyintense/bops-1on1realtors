import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { applyFurtherFeedback } from "../flow/feedback-effects.ts";
import { learnFromFeedback, ourListingKey } from "../flow/agent-feedback.ts";
import { automatchPairs, reapplyPenalties, totalScore, type AutomatchAsk } from "../flow/automatch.ts";
import { categoryOfRequest, fitsOurListing, liveCards, type LiveRequest } from "../flow/live-match.ts";
import { listingKey, type StatusRow } from "../flow/match-status.ts";
import type { Listing } from "../flow/source.ts";
import { digestRows } from "../flow/admin-digest.ts";
import type { LeadInput } from "../flow/automatch-leads.ts";

const NOW = new Date("2026-11-30T16:00:00.000-04:00");
const AREAS = new MemoryAreaResolver([
  { name: "Westmoorings", region: "North West" as const, neighbours: ["Glencoe"] },
  { name: "Glencoe", region: "North West" as const, neighbours: ["Westmoorings"] },
]);

const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1",
  title: "2 bed apartment, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: 1,
  status: "active",
  url: "https://1on1realtors.com/property/west-1",
  ...over,
});

const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-1",
  area: "Westmoorings",
  beds: 2,
  budget: 9000,
  currency: "TTD",
  type: "apartment",
  listingType: "rent",
  lastSeenAt: NOW.toISOString(),
  postedAt: NOW.toISOString(),
  sender: "+18685550101",
  text: "Hi, looking for a 2 bedroom apartment in Westmoorings for rent around 9,000, thank you.",
  ...over,
});

const row = (over: Partial<StatusRow> & Pick<StatusRow, "requestId" | "listingKey" | "status">): StatusRow => ({
  by: "dana@1on1.example",
  at: NOW.toISOString(),
  ...over,
});

const TEXT = "Hi, looking for a 2 bedroom apartment in Westmoorings for rent around 9,000, thank you.";

test("categoryOfRequest: a typeless bedded ask is residential and does not fit a commercial listing", () => {
  assert.equal(categoryOfRequest(null, 2), "residential");
  assert.equal(categoryOfRequest(null, 0), null);
  assert.equal(categoryOfRequest(null, null), null);
  assert.equal(categoryOfRequest("commercial", 2), "commercial");
  const ask: LiveRequest = { intent: "rent", area: "Westmoorings", beds: 2, bedsMax: null, propertyType: null, priceMin: null, priceMax: 9000, currency: "TTD", monthly: true };
  const shop = LISTING({ id: "c", title: "Retail shop, Westmoorings", propertyKind: "commercial" });
  const flat = LISTING();
  assert.equal(fitsOurListing(ask, shop), false);
  assert.equal(fitsOurListing(ask, flat), true);
  const typelessNoBeds: LiveRequest = { ...ask, beds: null };
  assert.equal(fitsOurListing(typelessNoBeds, shop), true, "unknown kind is still not checked");
});

test("learnFromFeedback is unchanged: already-with-another-agent alone does not drop the pair", async () => {
  const listing = LISTING();
  const pairs = await automatchPairs([ASK()], [listing], AREAS, NOW);
  const postIdOf = () => "aaaaaaaaaaaaaaaaaaaaaaaa";
  const statuses = [row({ requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey: ourListingKey(listing), status: "not-a-fit", reason: "already-with-another-agent" })];
  assert.equal(learnFromFeedback(pairs, statuses, postIdOf).length, pairs.length);
  assert.equal(applyFurtherFeedback(pairs, statuses, postIdOf).length, 0);
});

test("wrong-type-or-size drops later asks with the same type and beds on that listing", async () => {
  const listing = LISTING();
  const first = ASK({ id: "a" });
  const laterSame = ASK({ id: "b", sender: "+18685550999", text: "Different wording but still a 2 bed apartment in Westmoorings for 9k rent please." });
  const laterDifferent = ASK({ id: "c", beds: 3, sender: "+18685550888", text: "Now looking for a 3 bedroom apartment in Westmoorings around 9,000 to rent, thanks." });
  // 3 bed vs 2 bed listing may still be eligible (one more than asked is out... 2 < 3 so 3-bed ask may not pair). Use type change instead.
  const laterHouse = ASK({ id: "c", type: "house", sender: "+18685550888", text: "Looking for a 2 bedroom house in Westmoorings for rent around 9,000, thank you very much." });
  const pairs = await automatchPairs([first, laterSame, laterHouse], [listing], AREAS, NOW);
  const ids: Record<string, string> = { a: "aaaaaaaaaaaaaaaaaaaaaaaa", b: "bbbbbbbbbbbbbbbbbbbbbbbb", c: "cccccccccccccccccccccccc" };
  const statuses = [row({ requestId: ids.a, listingKey: ourListingKey(listing), status: "not-a-fit", reason: "wrong-type-or-size", context: { title: listing.title, askArea: "Westmoorings", listingArea: "Westmoorings", fingerprint: "1|9000|2|rent", askType: "apartment", askBeds: 2 } })];
  const after = applyFurtherFeedback(pairs, statuses, (id) => ids[id] ?? null);
  assert.equal(after.some((p) => p.ask.id === "a" || p.ask.id === "b"), false);
  assert.ok(after.some((p) => p.ask.id === "c"), "a different type can still match");
});

test("already-with-another-agent and another-1on1-agent drop similar later asks on that listing", async () => {
  const listing = LISTING();
  const first = ASK({ id: "a" });
  const similar = ASK({ id: "b", text: TEXT, lastSeenAt: new Date(NOW.getTime() - 86_400_000).toISOString() });
  const pairs = await automatchPairs([first, similar], [listing], AREAS, NOW);
  const postIdOf = (id: string) => (id === "a" ? "aaaaaaaaaaaaaaaaaaaaaaaa" : "bbbbbbbbbbbbbbbbbbbbbbbb");
  for (const reason of ["already-with-another-agent", "another-1on1-agent"] as const) {
    const statuses = [row({ requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey: ourListingKey(listing), status: "not-a-fit", reason })];
    assert.equal(applyFurtherFeedback(pairs, statuses, postIdOf).length, 0, reason);
  }
});

test("over-budget drops a later similar ask that is still short of the price, but not a higher budget that covers it", async () => {
  const listing = LISTING({ price: 10_000 });
  const first = ASK({ id: "a", budget: 8500 });
  const stillShort = ASK({ id: "b", budget: 8500, text: TEXT });
  const covers = ASK({ id: "c", budget: 12_000, sender: "+18685550999", text: "Hi, I can go up to 12,000 for a 2 bedroom apartment in Westmoorings to rent, thanks so much." });
  const pairs = await automatchPairs([first, stillShort, covers], [listing], AREAS, NOW);
  const ids: Record<string, string> = { a: "aaaaaaaaaaaaaaaaaaaaaaaa", b: "bbbbbbbbbbbbbbbbbbbbbbbb", c: "cccccccccccccccccccccccc" };
  const statuses = [row({ requestId: ids.a, listingKey: ourListingKey(listing), status: "not-a-fit", reason: "over-budget" })];
  const after = applyFurtherFeedback(pairs, statuses, (id) => ids[id] ?? null);
  assert.equal(after.some((p) => p.ask.id === "a" || p.ask.id === "b"), false);
  // covers may not be sameDemandIdentity with first (budget gap > 10%), so it should remain either way
  assert.ok(after.some((p) => p.ask.id === "c"));
});

test("client-unreachable drops same-sender similar asks, not a different person", async () => {
  const listing = LISTING();
  const first = ASK({ id: "a" });
  const samePerson = ASK({ id: "b", text: TEXT });
  const other = ASK({ id: "c", sender: "+18685550999", text: "Hello, I am a different renter looking for a 2 bed apartment in Westmoorings around 9k, thanks." });
  const pairs = await automatchPairs([first, samePerson, other], [listing], AREAS, NOW);
  const ids: Record<string, string> = { a: "aaaaaaaaaaaaaaaaaaaaaaaa", b: "bbbbbbbbbbbbbbbbbbbbbbbb", c: "cccccccccccccccccccccccc" };
  const statuses = [row({ requestId: ids.a, listingKey: ourListingKey(listing), status: "not-a-fit", reason: "client-unreachable" })];
  const after = applyFurtherFeedback(pairs, statuses, (id) => ids[id] ?? null);
  assert.equal(after.some((p) => p.ask.id === "a" || p.ask.id === "b"), false);
  assert.ok(after.some((p) => p.ask.id === "c"));
});

test("listing-unavailable hides a market listing from live cards for every request", () => {
  const item = { title: "Market house", url: "https://example.com/listing/1", source: "WhatsApp", price: "TT$9,000", area: "Westmoorings", beds: 2, reason: null };
  const key = listingKey(item);
  const request = { intent: "rent" as const, area: "Westmoorings", beds: 2, bedsMax: null, propertyType: "apartment", priceMin: null, priceMax: 9000, currency: "TTD" as const, monthly: true };
  const entries = [
    { messageId: "m1", requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", senderPhone: "+18685550101", receivedAt: NOW.toISOString(), status: "matched" as const, request, matches: [item], ours: [] },
    { messageId: "m2", requestId: "bbbbbbbbbbbbbbbbbbbbbbbb", senderPhone: "+18685550999", receivedAt: NOW.toISOString(), status: "matched" as const, request, matches: [item], ours: [] },
  ];
  const statuses = [row({ requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey: key, status: "not-a-fit", reason: "listing-unavailable" })];
  const cards = liveCards(entries, 10, { statuses, hideMarked: true });
  assert.equal(cards.every((c) => c.matches.length === 0), true);
});

const lead = (over: Partial<LeadInput> & { postId: string; listingKey: string; score?: number; ourAgent?: boolean; senderPhone?: string; text?: string }): LeadInput => ({
  score: over.score ?? 90,
  reason: "test",
  listingKey: over.listingKey,
  ourAgent: over.ourAgent,
  ask: {
    postId: over.postId,
    area: "Westmoorings",
    beds: 2,
    budget: 9000,
    currency: "TTD",
    type: "apartment",
    listingType: "rent",
    lastSeenAt: NOW.toISOString(),
    postedAt: NOW.toISOString(),
    senderName: "Pat",
    firm: over.ourAgent ? "1on1 Realtors" : "Other Agency",
    senderPhone: over.senderPhone ?? "+18685550101",
    originalText: over.text ?? TEXT,
  },
  listing: { title: "2 bed", url: "https://1on1realtors.com/property/west-1", price: 9000, currency: "TTD", ttdEquiv: null, agentId: 1, agentName: "Dana", area: "Westmoorings", beds: 2, type: "apartment", address: null, furnishing: "FF" },
});

test("digestRows: same-demand reposts fold, our-agent asks are not emailed, and Contacted suppresses a later similar ask", () => {
  const listingKey = "url:https://1on1realtors.com/property/west-1";
  const a = lead({ postId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey, score: 90 });
  const repost = lead({ postId: "bbbbbbbbbbbbbbbbbbbbbbbb", listingKey, score: 88, senderPhone: "+18685550101", text: TEXT });
  const our = lead({ postId: "cccccccccccccccccccccccc", listingKey: "url:https://1on1realtors.com/property/west-2", score: 91, ourAgent: true, senderPhone: "+18685550777" });
  const folded = digestRows([a, repost, our], []);
  assert.equal(folded.length, 1);
  assert.equal(folded[0]?.ask.postId, "aaaaaaaaaaaaaaaaaaaaaaaa");

  const later = lead({ postId: "dddddddddddddddddddddddd", listingKey, senderPhone: "+18685550101", text: TEXT });
  const statuses = [row({ requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", listingKey, status: "contacted" })];
  assert.equal(digestRows([a, later], statuses).length, 0);
});

test("a house-only ask stays penalised against an apartment after an agent marks the nearby area wrong", async () => {
  // A house-only ask in Glencoe; the 1on1 apartment is in nearby Westmoorings. The kind penalty (30) is on the pair.
  const ask = ASK({ area: "Glencoe", type: "house", text: "Good morning. I need a house in Glencoe that’s unfurnished. 2 bedrooms, around 9,000." });
  const pairs = await automatchPairs([ask], [LISTING()], AREAS, NOW);
  assert.equal(pairs.length, 1);
  const before = pairs[0];
  assert.equal(before.areaRelation, "nearby");
  assert.equal(before.penalty?.points, 30);
  assert.equal(before.score, totalScore(before.parts) - 30);

  const wrongArea = row({ requestId: "req-1", listingKey: ourListingKey(LISTING()), status: "not-a-fit", reason: "wrong-area", context: { askArea: "Glencoe", listingArea: "Westmoorings" } as StatusRow["context"] });
  const learned = learnFromFeedback(pairs, [wrongArea], () => "req-1");
  // learnFromFeedback (unchanged) rescores the lowered pair from its parts, so on its own the penalty is lost...
  assert.equal(learned[0].score, totalScore(learned[0].parts));
  // ...and the final pass puts it back: lowered area, still 30 off, never above where it started.
  const [after] = reapplyPenalties(applyFurtherFeedback(learned, [wrongArea], () => "req-1"));
  assert.equal(after.score, totalScore(after.parts) - 30);
  assert.ok(after.score < before.score, `${after.score} < ${before.score}`);
});

test("reapplyPenalties keeps the furnishing cap and leaves unpenalised pairs alone", () => {
  const base = { ask: ASK(), listing: LISTING(), areaRelation: "same" as const, reason: "" };
  const parts = { price: 25, area: 30, beds: 20, saleRent: 5, kind: 5, recency: 15 };
  const capped = { ...base, parts, score: 100, penalty: { points: 15, cap: 74 } };
  const plain = { ...base, parts, score: 100 };
  const [a, b] = reapplyPenalties([capped, plain]);
  assert.equal(b.score, 74);
  assert.equal(a.score, 100);
});
