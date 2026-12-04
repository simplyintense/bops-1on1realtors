import assert from "node:assert/strict";
import { test } from "node:test";
import { ourListingKey } from "../flow/agent-feedback.ts";
import { planAlertDispatch, type AlertSentRow, type AutoMatchAlert } from "../flow/automatch-alert.ts";
import type { AutomatchAsk } from "../flow/automatch.ts";
import { previouslyEmailed, PREVIOUSLY_REASON, type PreviouslyAsk, type PreviouslyInput, type PreviouslyPair } from "../flow/previously-emailed.ts";
import type { StatusRow } from "../flow/match-status.ts";
import type { Listing } from "../flow/source.ts";

const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "1",
  title: "Moka house",
  listingType: "sale",
  area: "Moka",
  price: 2_000_000,
  currency: "TTD",
  beds: 3,
  baths: 2,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/moka-house",
  ...over,
});
const ASK = (over: Partial<AutomatchAsk> = {}): AutomatchAsk => ({
  id: "ask-1",
  area: "Moka",
  beds: 3,
  budget: 2_100_000,
  currency: "TTD",
  type: "house",
  listingType: "sale",
  lastSeenAt: "2026-12-01T10:00:00.000Z",
  ...over,
});
const LEAD = (a: AutomatchAsk, postId: string): PreviouslyAsk["lead"] => ({
  postId,
  area: a.area,
  beds: a.beds,
  budget: a.budget,
  currency: a.currency,
  type: a.type,
  listingType: a.listingType,
  lastSeenAt: a.lastSeenAt,
  senderName: "Sam",
  firm: null,
  senderPhone: "",
  originalText: null,
});
const askOf = (over: Partial<AutomatchAsk> = {}, status: string | null = null, matchable = true): PreviouslyAsk => {
  const a = ASK(over);
  return { lead: LEAD(a, "r1"), status, matchable: matchable ? a : null };
};
const SENT = (listing: Listing, requestId = "r1", at = "2026-12-02T09:00:00.000Z"): AlertSentRow => ({ requestId, listingKey: ourListingKey(listing), at, kind: "sent" });
const me = { owner: false, agentId: 7 };

function run(o: Partial<PreviouslyInput> & { listing?: Listing | null; pair?: Partial<PreviouslyPair> | null; ask?: PreviouslyAsk | null }) {
  const listing = o.listing === undefined ? LISTING() : o.listing;
  const key = ourListingKey(LISTING());
  return previouslyEmailed({
    sent: o.sent ?? [SENT(LISTING())],
    pairs: o.pair ? [{ score: 60, listingKey: key, ask: { postId: "r1" }, ...o.pair }] : (o.pairs ?? []),
    listings: listing ? [listing] : [],
    agentNames: new Map([[7, "Ann"]]),
    asks: o.ask === null ? new Map() : new Map([["r1", o.ask ?? askOf()]]),
    statuses: o.statuses ?? [],
    me: o.me ?? me,
    agentFilter: o.agentFilter,
  });
}

test("a sent alert whose pair is still a strong row is not listed", () => {
  assert.deepEqual(run({ pair: { score: 80 } }), []);
});

test("a repost folded under another request keeps the pair active", () => {
  assert.deepEqual(run({ pair: { score: 80, ask: { postId: "other" }, foldedPostIds: ["r1"] } }), []);
});

test("suppressed alerts never went out, so they are not listed", () => {
  assert.deepEqual(run({ sent: [{ ...SENT(LISTING()), kind: "suppressed" }] }), []);
});

test("a skip-reason row is kind sent but nothing was emailed, so it is not listed as an alert that went out", () => {
  assert.equal(run({ sent: [SENT(LISTING())] }).length, 1, "a real sent row is listed");
  assert.deepEqual(run({ sent: [{ ...SENT(LISTING()), reason: "not approved for catch-up" }] }), []);
});

test("the pair fell to fair: still on file, with the score and the 75 it needs", () => {
  const [r] = run({ pair: { score: 62 } });
  assert.equal(r.reasonCode, "now-fair");
  assert.match(r.reason, /fair one \(score 62\).*75/);
  assert.equal(r.agentName, "Ann");
  assert.equal(r.listingTitle.length > 0, true);
  assert.match(r.ask, /Looking to buy/);
});

test("listing reasons: sold, withdrawn, on hold in its title, gone from the CRM", () => {
  assert.equal(run({ listing: LISTING({ status: "sold" }) })[0].reason, PREVIOUSLY_REASON["listing-sold"]);
  assert.equal(run({ listing: LISTING({ status: "withdrawn" }) })[0].reasonCode, "listing-unavailable");
  assert.equal(run({ listing: LISTING({ title: "Moka house - Under Offer" }) })[0].reasonCode, "listing-unavailable");
  // Gone from the CRM: no holder, so an owner sees it and the agent does not.
  assert.deepEqual(run({ listing: null }), []);
  const [gone] = run({ listing: null, me: { owner: true, agentId: null } });
  assert.equal(gone.reasonCode, "listing-gone");
  assert.equal(gone.agentName, null);
});

test("request reasons: set aside, gone, unmatchable", () => {
  assert.equal(run({ ask: askOf({}, "parked") })[0].reasonCode, "request-set-aside");
  assert.equal(run({ ask: askOf({}, "ignored") })[0].reasonCode, "request-set-aside");
  assert.equal(run({ ask: null })[0].reasonCode, "request-gone");
  assert.equal(run({ ask: askOf({}, null, false) })[0].reasonCode, "request-unmatchable");
});

test("a request that changed names the rule that no longer fits", () => {
  assert.equal(run({ ask: askOf({ listingType: "rent" }) })[0].reasonCode, "type-changed");
  assert.equal(run({ ask: askOf({ beds: 5 }) })[0].reasonCode, "beds-changed");
  assert.equal(run({ ask: askOf({ budget: 500_000 }) })[0].reasonCode, "price-or-kind");
  // Everything still fits but there is no row: the score fell below fair.
  assert.equal(run({})[0].reasonCode, "fell-below");
});

test("a mark by the agent is shown with its reason, and a marked strong pair is listed with its card", () => {
  const statuses: StatusRow[] = [{ requestId: "r1", listingKey: ourListingKey(LISTING()), status: "not-a-fit", by: "ann@example.test", at: "2026-12-02T10:00:00.000Z", reason: "over-budget" }];
  const [r] = run({ pair: { score: 80 }, statuses });
  assert.equal(r.reasonCode, "marked");
  assert.equal(r.reason, "Marked not a fit.");
  assert.equal(r.outcomeLabel, "Not a fit · Over budget");
  assert.match(r.cardId ?? "", /^lead-r1-[0-9a-f]{8}$/);
  // A listing that sold wins over the mark as the reason; the mark is still shown.
  const sold = run({ listing: LISTING({ status: "sold" }), statuses })[0];
  assert.equal(sold.reasonCode, "listing-sold");
  assert.equal(sold.outcomeLabel, "Not a fit · Over budget");
});

test("an agent sees only the listings they hold; an owner sees all and can filter by agent", () => {
  const other = { ...me, agentId: 9 };
  assert.deepEqual(run({ me: other }), []);
  assert.equal(run({ me: { owner: true, agentId: null } }).length, 1);
  assert.equal(run({ me: { owner: true, agentId: null }, agentFilter: 7 }).length, 1);
  assert.equal(run({ me: { owner: true, agentId: null }, agentFilter: 9 }).length, 0);
  assert.equal(run({ me: { owner: true, agentId: null }, agentFilter: "unassigned" }).length, 0);
  // Not an owner: the filter is ignored.
  assert.equal(run({ me: other, agentFilter: 7 }).length, 0);
  // Unassigned listings are the office's: owners only.
  const office = LISTING({ agentId: 0 });
  assert.deepEqual(run({ listing: office, sent: [SENT(office)] }), []);
  assert.equal(run({ listing: office, sent: [SENT(office)], me: { owner: true, agentId: null }, agentFilter: "unassigned" }).length, 1);
});

test("newest first, and reposts of one request on one listing are shown once", () => {
  const a = LISTING({ id: "1" });
  const b = LISTING({ id: "2", title: "Other house", url: "https://1on1realtors.com/property/other" });
  const asks = new Map<string, PreviouslyAsk>([["r1", askOf()], ["r2", { ...askOf(), lead: LEAD(ASK(), "r2") }]]);
  const rows = previouslyEmailed({
    sent: [SENT(a, "r1", "2026-12-01T09:00:00.000Z"), SENT(a, "r2", "2026-12-02T09:00:00.000Z"), SENT(b, "r1", "2026-12-03T09:00:00.000Z")],
    pairs: [],
    listings: [a, b],
    agentNames: new Map(),
    asks,
    statuses: [],
    me: { owner: true, agentId: null },
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].listingKey, ourListingKey(b));
  assert.equal(rows[1].requestId, "r2");
});

test("the list never changes who is emailed: a sent pair is still skipped by the alert planner", () => {
  const listing = LISTING();
  const alert = { requestId: "r1", listingKey: ourListingKey(listing) } as AutoMatchAlert;
  const plan = planAlertDispatch([alert], [SENT(listing)], { enabled: true, sendExisting: false });
  assert.equal(plan.send.length, 0);
  assert.equal(plan.skip.length, 1);
});

test("agent-facing reasons never name the people or systems behind the matching", () => {
  const all = Object.values(PREVIOUSLY_REASON).join(" ");
  assert.doesNotMatch(all, /\b(?:miles|bops|periskope|group|cc|bcc|desk)\b/i);
});
