import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isListingHolderAsk,
  isOurAgentAsk,
  nearDuplicateText,
  normalizeAskText,
  sameDemandIdentity,
  sameSender,
  demandIdentityOf,
  isSuppressedSimilarAsk,
} from "../flow/demand-identity.ts";
import { type AskFacts } from "../flow/ask-match.ts";

const NOW = Date.parse("2026-11-30T16:00:00.000-04:00");

test("an ask from the listing's own holding agent is left out; another 1on1 agent's ask, or a listing with no agent, is not", () => {
  const agents = [
    { id: 7, phone: "+1 (868) 555-0107" },
    { id: 9, phone: "+18685550109" },
  ];
  assert.equal(isListingHolderAsk("+18685550107", 7, agents), true, "the holder's own number, in another format, is their own ask");
  assert.equal(isListingHolderAsk("18685550107", 7, agents), true, "digits only agree too");
  assert.equal(isListingHolderAsk("+18685550109", 7, agents), false, "another 1on1 agent asking on the holder's listing stays in");
  assert.equal(isListingHolderAsk("+18685550199", 7, agents), false, "a buyer's number is not the holder's");
  assert.equal(isListingHolderAsk("+18685550107", 0, agents), false, "no holding agent (0) is nobody's own ask");
  assert.equal(isListingHolderAsk("+18685550107", 3, agents), false, "an agent id that isn't in the list gives nothing");
  assert.equal(isListingHolderAsk(null, 7, agents), false, "a missing sender can't be matched");
});
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

const facts = (over: Partial<AskFacts> = {}): AskFacts => ({
  area: "Maraval",
  development: null,
  beds: 3,
  price: 2_500_000,
  currency: "TTD",
  type: "house",
  listingType: "sale",
  ...over,
});

const ident = (over: Partial<ReturnType<typeof demandIdentityOf>> & Partial<AskFacts> = {}) =>
  demandIdentityOf(facts(over), { sender: over.sender, text: over.text, at: over.at });

const TEXT =
  "Hi, looking for a 3 bedroom house in Maraval for sale, budget around 2.5 million, please share.";

test("same sender: last 7 digits agree across +1 868 and local forms", () => {
  assert.equal(sameSender("+1 868 555 0101", "8685550101"), true);
  assert.equal(sameSender("+18685550101", "555-0101"), true);
  assert.equal(sameSender("+18685550101", "+18685550102"), false);
  assert.equal(sameSender("123", "123"), false, "short numbers never match");
});

test("near-identical text: same after normalizing, or one contains the other when long enough", () => {
  assert.equal(nearDuplicateText(TEXT, TEXT.toUpperCase() + " http://wa.me/x"), true);
  assert.equal(nearDuplicateText(TEXT, `Repost: ${TEXT}`), true);
  assert.equal(nearDuplicateText("3 bed west", "3 bed west please"), false, "short text must not fold");
  assert.equal(nearDuplicateText(TEXT, "Looking for a 2 bed apartment in Tobago under 1m, thanks a lot everyone"), false);
});

test("same demand: same sender and criteria fold even without text", () => {
  const a = ident({ sender: "+18685550101", at: ago(1) });
  const b = ident({ sender: "8685550101", at: ago(2) });
  assert.equal(sameDemandIdentity(a, b, NOW), true);
});

test("same demand: missing sender still folds on near-identical text", () => {
  const a = ident({ text: TEXT, at: ago(1) });
  const b = ident({ text: `repost ${TEXT}`, at: ago(1) });
  assert.equal(sameDemandIdentity(a, b, NOW), true);
});

test("a different person with the same criteria and different text is not the same demand", () => {
  const a = ident({ sender: "+18685550101", text: TEXT, at: ago(1) });
  const b = ident({
    sender: "+18685550999",
    text: "Good morning, I am also looking for a 3 bed house in Maraval around 2.5m to buy, thank you.",
    at: ago(1),
  });
  assert.equal(sameDemandIdentity(a, b, NOW), false);
});

test("asks older than the 14-day window do not fold", () => {
  const a = ident({ sender: "+18685550101", at: ago(1) });
  const b = ident({ sender: "+18685550101", at: ago(20) });
  assert.equal(sameDemandIdentity(a, b, NOW), false);
});

test("Contacted on a listing suppresses a later same-sender or near-duplicate ask on that listing", () => {
  const first = ident({ sender: "+18685550101", text: TEXT, at: ago(2) });
  const later = ident({ sender: "+18685550101", text: TEXT, at: ago(1) });
  const rows = [{ listingKey: "url:https://1on1realtors.com/p/1", requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", status: "contacted" as const }];
  const askOf = (id: string) => (id === "aaaaaaaaaaaaaaaaaaaaaaaa" ? first : null);
  assert.equal(isSuppressedSimilarAsk("url:https://1on1realtors.com/p/1", later, rows, askOf), true);
  assert.equal(isSuppressedSimilarAsk("url:https://1on1realtors.com/p/other", later, rows, askOf), false);
});

test("a different buyer with the same criteria is not suppressed after someone else was contacted", () => {
  const first = ident({ sender: "+18685550101", text: TEXT, at: ago(2) });
  const other = ident({
    sender: "+18685550999",
    text: "Hello team, another buyer here seeking a 3 bedroom house in Maraval at about 2.5 million to purchase.",
    at: ago(1),
  });
  const rows = [{ listingKey: "url:l", requestId: "aaaaaaaaaaaaaaaaaaaaaaaa", status: "contacted" as const }];
  assert.equal(isSuppressedSimilarAsk("url:l", other, rows, (id) => (id.startsWith("a") ? first : null)), false);
});

test("isOurAgentAsk: a CRM agent phone or a 1on1 firm name", () => {
  const agents = [{ phone: "+1 868 555 0101", name: "Alex Agent" }];
  assert.equal(isOurAgentAsk({ senderPhone: "8685550101" }, agents), true);
  assert.equal(isOurAgentAsk({ senderPhone: "8685550999", firm: "1on1 Realtors" }, agents), true);
  assert.equal(isOurAgentAsk({ senderPhone: "8685550999", senderName: "Pat of One on One Realty" }, agents), true);
  assert.equal(isOurAgentAsk({ senderPhone: "8685550999", firm: "ABC Realty" }, agents), false);
});

test("normalizeAskText drops urls and punctuation", () => {
  assert.equal(normalizeAskText("Hello, WORLD!! https://example.com/x"), "hello world");
});

test("two different senders are not the same demand even with the same long text", () => {
  const a = ident({ sender: "+18685550101", text: TEXT, at: ago(1) });
  const b = ident({ sender: "+18685550999", text: TEXT, at: ago(1) });
  assert.equal(sameDemandIdentity(a, b, NOW), false);
});

test("short identical text does not count as a near-duplicate", () => {
  assert.equal(nearDuplicateText("Invented test ask", "Invented test ask"), false);
});
