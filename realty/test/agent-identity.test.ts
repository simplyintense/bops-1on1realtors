import assert from "node:assert/strict";
import { test } from "node:test";
import { agentIdOfSender, isOwnAgentListing, normalizePhone, parseAgentAltPhones, withAltPhones, type AgentIdentity } from "../flow/agent-identity.ts";
import { isListingHolderAsk, isOurAgentAsk } from "../flow/demand-identity.ts";
import { notOwnListingRows } from "../node/automatch-alert.ts";
import type { AutomatchRow } from "../node/automatch.ts";

/** Invented people and 555-style numbers only. Agent 7 is "Dana", agent 8 is "Eve" (same firm, a different agent). */
const DANA: AgentIdentity = { id: 7, phone: "+18685550107", email: "dana@1on1.example", altPhones: ["+18685550177"] };
const EVE: AgentIdentity = { id: 8, phone: "8685550108", email: "eve@1on1.example" };
const AGENTS: AgentIdentity[] = [DANA, EVE];

test("normalizePhone: T&T local, 868 and +1868 forms, plain 11-digit, WhatsApp suffixes, other international, empty", () => {
  assert.equal(normalizePhone("555-0101"), "+18685550101", "7 digits are a local T&T number");
  assert.equal(normalizePhone("+1 868 555 0101"), "+18685550101");
  assert.equal(normalizePhone("(868) 555-0101"), "+18685550101", "10 digits starting 868 get the country code 1");
  assert.equal(normalizePhone("868-555-0101"), "+18685550101");
  assert.equal(normalizePhone("18685550101"), "+18685550101", "11 digits starting 1 are kept");
  assert.equal(normalizePhone("18685550101@c.us"), "+18685550101", "a WhatsApp @c.us suffix is dropped");
  assert.equal(normalizePhone("18685550101@s.whatsapp.net"), "+18685550101", "a @s.whatsapp.net suffix is dropped");
  assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958", "another number of 8 or more digits keeps its digits");
  assert.equal(normalizePhone("12345"), null, "short numbers are not phones");
  assert.equal(normalizePhone(""), null, "empty");
  assert.equal(normalizePhone("   "), null, "blank");
  assert.equal(normalizePhone("@c.us"), null, "a suffix with no digits");
  assert.equal(normalizePhone(null), null);
  assert.equal(normalizePhone(undefined), null);
});

test("agentIdOfSender: by primary phone, by an alt phone, by email (any case), none, and ambiguous", () => {
  assert.equal(agentIdOfSender({ phone: "+1 (868) 555-0107" }, AGENTS), 7, "the primary phone, another format");
  assert.equal(agentIdOfSender({ phone: "+18685550177@c.us" }, AGENTS), 7, "Dana's alt phone, with a WhatsApp suffix");
  assert.equal(agentIdOfSender({ phone: "868 555 0108" }, AGENTS), 8, "Eve's primary, written locally");
  assert.equal(agentIdOfSender({ email: "DANA@1on1.example" }, AGENTS), 7, "the email, whatever the case");
  assert.equal(agentIdOfSender({ phone: "+18685550199" }, AGENTS), null, "a buyer's number is no agent");
  assert.equal(agentIdOfSender({}, AGENTS), null, "nothing to match on");
  assert.equal(agentIdOfSender({ phone: "+18685550107" }, []), null, "no agents");
  assert.equal(agentIdOfSender({ phone: "+18685550177", email: "eve@1on1.example" }, AGENTS), null, "Dana's alt phone with Eve's email is two agents: ambiguous");
  assert.equal(agentIdOfSender({ phone: "+18685550107" }, [DANA, { id: 9, phone: "+18685550107" }]), null, "the same phone on two agents is ambiguous");
  assert.equal(agentIdOfSender({ phone: "+18685550107", email: "dana@1on1.example" }, AGENTS), 7, "the same agent by phone and email is one agent");
});

test("isOwnAgentListing: true for the listing's own agent via an alt phone; false for a different agent at the same firm", () => {
  assert.equal(isOwnAgentListing({ phone: "+18685550177" }, 7, AGENTS), true, "Dana's second number, on Dana's listing");
  assert.equal(isOwnAgentListing({ phone: "+18685550108" }, 7, AGENTS), false, "Eve posting on Dana's listing is a buyer's ask, not Dana's own");
  assert.equal(isOwnAgentListing({ phone: "+18685550177" }, 8, AGENTS), false, "Dana's number on Eve's listing");
  assert.equal(isOwnAgentListing({ phone: "+18685550177" }, 0, AGENTS), false, "no holding agent is nobody's own listing");
  assert.equal(isOwnAgentListing({ phone: "+18685550177" }, -1, AGENTS), false);
});

test("isListingHolderAsk matches the holder's alt phone and keeps the old rules", () => {
  assert.equal(isListingHolderAsk("+18685550177", 7, AGENTS), true, "the holder's alt phone");
  assert.equal(isListingHolderAsk("+18685550107", 7, AGENTS), true, "the holder's primary phone");
  assert.equal(isListingHolderAsk("+18685550108", 7, AGENTS), false, "another agent in the list");
  assert.equal(isListingHolderAsk(null, 7, AGENTS), false);
});

test("isOurAgentAsk matches an alt phone too", () => {
  assert.equal(isOurAgentAsk({ senderPhone: "8685550177" }, AGENTS), true);
  assert.equal(isOurAgentAsk({ senderPhone: "8685550199" }, AGENTS), false);
});

test("parseAgentAltPhones: a valid map, and bad input gives an empty map without throwing", () => {
  const m = parseAgentAltPhones('{"125":["+18685551234","868 555 9999"],"126":"+18685552222"}');
  assert.deepEqual([...m.entries()], [
    [125, ["+18685551234", "868 555 9999"]],
    [126, ["+18685552222"]],
  ]);
  assert.equal(parseAgentAltPhones(undefined).size, 0, "unset");
  assert.equal(parseAgentAltPhones("").size, 0, "blank");
  assert.equal(parseAgentAltPhones("{not json").size, 0, "invalid JSON never throws");
  assert.equal(parseAgentAltPhones("[1,2]").size, 0, "an array is not a map");
  assert.equal(parseAgentAltPhones("null").size, 0);
  assert.deepEqual([...parseAgentAltPhones('{"x":["+18685550101"],"0":["+18685550102"],"7":[5,"  ",""]}').entries()], [], "bad keys and empty or non-string values are skipped");
});

test("withAltPhones merges alt phones onto the agents by id and keeps the rest", () => {
  const input: AgentIdentity[] = [
    { id: 7, phone: "+18685550107", email: null },
    { id: 8, phone: null, email: null, altPhones: ["+18685550300"] },
  ];
  const merged = withAltPhones(input, new Map([[7, ["+18685550177"]], [8, ["+18685550301"]]]));
  assert.deepEqual(merged[0], { id: 7, phone: "+18685550107", email: null, altPhones: ["+18685550177"] });
  assert.deepEqual(merged[1].altPhones, ["+18685550300", "+18685550301"], "existing alt phones are kept");
  const other: AgentIdentity[] = [{ id: 9, phone: null, email: null }];
  const untouched = withAltPhones(other, new Map([[7, ["+18685550177"]]]));
  assert.equal(untouched[0].altPhones, undefined, "an agent with no entry is unchanged");
});

test("notOwnListingRows drops a pair whose request is from the listing's own agent (alert-time check)", () => {
  const row = (sender: string, agentId: number | null) => ({ ask: { sender, senderPhone: sender }, listing: { agentId } }) as unknown as AutomatchRow;
  const kept = notOwnListingRows([row("+18685550177", 7), row("+18685550199", 7), row("+18685550108", 7), row("+18685550177", 8)], AGENTS);
  assert.deepEqual(
    kept.map((r) => [r.ask.sender, r.listing.agentId]),
    [
      ["+18685550199", 7],
      ["+18685550108", 7],
      ["+18685550177", 8],
    ],
    "Dana's alt-phone request on her own listing is dropped; a buyer's and Eve's on Dana's are kept; Dana's on Eve's is kept",
  );
  assert.equal(notOwnListingRows([row("+18685550177", null)], AGENTS).length, 1, "an unassigned listing has no own agent");
});
