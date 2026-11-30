import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findActions, dueFrom } from "../actions.ts";
import { CrmIndex, phoneKey } from "../dedupe.ts";
import { findBudget, findAreas, findInterest, findNames, findPhones, leadFacts, looksLikeLead, normalizePhone } from "../extract.ts";
import { factsOf } from "../flow/periskope.ts";
import { readExport } from "../wa-reader.ts";
import { detectOrder, parseChat } from "../whatsapp.ts";
import { chatTextFromZip, writeZip } from "../zip.ts";

/** The WhatsApp export reader against synthetic exports (test/fixtures: made-up people, 555 numbers). */

const fixture = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));
const agents = [
  { id: 3, name: "Kerry Ann Test", email: null, phone: null },
  { id: 4, name: "Devon Example", email: null, phone: null },
];
const crm = new CrmIndex([{ table: "crm_clients", id: "c-1", name: "Pat Existing", email: null, phone: "(868) 555-0177", agentId: 3 }]);

test("parses an iPhone export: senders, times, notices and media apart", () => {
  const msgs = parseChat(fixture("sample-export.txt").toString("utf8"));
  assert.equal(msgs.length, 10);
  assert.equal(msgs[0].system, true, "the encryption notice is a system line");
  assert.equal(msgs[1].sender, "Kerry Ann Test");
  assert.equal(msgs[1].at, "2026-10-28T09:02:40");
  assert.equal(msgs[4].media, true);
  assert.equal(msgs[5].sender, "+1 (868) 555-0199");
});

test("parses an Android export with 12-hour times and month first", () => {
  const text = fixture("sample-android.txt").toString("utf8");
  assert.equal(detectOrder(text.split("\n")), "mdy");
  const msgs = parseChat(text);
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].at, "2026-10-28T09:02:00");
  assert.equal(msgs[2].media, true);
});

test("continuation lines join the message before", () => {
  const msgs = parseChat("[01/11/2026, 10:00:00] A Person: first line\nsecond line\n[01/11/2026, 10:01:00] B Person: next");
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].text, "first line\nsecond line");
});

test("phones: T&T numbers in every common way, normalized", () => {
  assert.deepEqual(findPhones("call 868-555-0142 or (868) 555 0143 or +1 868 555 0144 or 555-0145"), ["+18685550142", "+18685550143", "+18685550144", "+18685550145"]);
  assert.equal(normalizePhone("1-868-555-0142"), "+18685550142");
  assert.deepEqual(findPhones("price TT$3,500,000"), []);
  assert.equal(phoneKey("+1 (868) 555-0177"), phoneKey("868 555 0177"));
});

test("budgets: ranges, millions, monthly rent, currency", () => {
  assert.deepEqual(findBudget("budget TT$2.5M - 3M"), { min: 2_500_000, max: 3_000_000, currency: "TTD", period: null, text: "TT$2.5M - 3M" });
  const rent = findBudget("My budget is $8,000 a month");
  assert.equal(rent?.max, 8000);
  assert.equal(rent?.period, "month");
  assert.equal(findBudget("land in Tobago, US$450k")?.currency, "USD");
  assert.equal(findBudget("3-4 bedrooms please"), null);
  for (const [text, max] of [["1m budget", 1_000_000], ["1M", 1_000_000], ["1 mil", 1_000_000], ["$1m", 1_000_000], ["1.2m budget", 1_200_000]] as const) {
    const b = findBudget(text);
    assert.equal(b?.max, max, text);
    assert.equal(b?.currency, "TTD", text);
  }
  assert.equal(findBudget("US$1m")?.currency, "USD");
  assert.equal(findBudget("1m in USD")?.currency, "USD");
  assert.equal(findBudget("a 5 m x 10 m lot") , null, "a spaced m is not millions");
  const slash = findBudget("Budget $7000/7500");
  assert.equal(slash?.min, 7000);
  assert.equal(slash?.max, 7500);
  assert.equal(slash?.currency, "TTD");
});

test("areas, kind of property and names", () => {
  assert.deepEqual(findAreas("Westmoorings or Diego Martin, maybe West Moorings"), ["Westmoorings", "Diego Martin"]);
  assert.deepEqual(findAreas("in central locations"), ["Central locations"]);
  assert.deepEqual(findAreas("a one bedroom in central"), ["Central"], "bare central is the Central region");
  assert.deepEqual(findAreas("central Woodbrook"), ["Woodbrook"], "a named central area wins over the group");
  assert.ok(findAreas("St James or Newtown").includes("St. James"));
  assert.ok(findAreas("St James or Newtown").includes("Newtown"));
  assert.deepEqual(findInterest("a 3 bed townhouse to buy"), { intent: "buy", types: ["townhouse"], bedrooms: 3, bedroomsMax: null });
  assert.deepEqual(findInterest("two bedroom apartment for rent").intent, "rent");
  assert.deepEqual(findAreas("Any La Fontaine units for rent"), ["La Fontaine"]);
  assert.equal(findAreas("Westhills 3 bed")[0], "West Hills");
  assert.equal(findAreas("West Hills, Petit Valley")[0], "West Hills");
  assert.ok(findAreas("West Hills, Petit Valley").includes("Petit Valley"));
  assert.equal(findAreas("a unit at One Woodbrook Place")[0], "One Woodbrook Place");
  assert.ok(findInterest("Any La Fontaine units for rent").types.includes("apartment"));
  assert.ok(findInterest("search for a 3 bedroom unit in Westhills").types.includes("apartment"));
  assert.ok(!findInterest("storage units in Westmoorings").types.includes("apartment"));
  assert.ok(findInterest("house in West Hills").types.includes("house"));
  assert.ok(!findInterest("house in West Hills").types.includes("apartment"));
  assert.deepEqual(findNames("New client Jordan Sample is looking"), ["Jordan Sample"]);
  assert.deepEqual(findNames("name: Chris Placeholder"), ["Chris Placeholder"]);
  assert.equal(looksLikeLead("Lunch anyone?"), false);
});

test("action items with due days from the message's date", () => {
  const [a] = findActions("@Kerry Ann please call her tomorrow", "2026-10-28T09:10:22");
  assert.equal(a.kind, "call");
  assert.equal(a.due, "2026-10-29");
  assert.deepEqual(a.mentions, ["Kerry Ann"]);
  assert.equal(dueFrom("viewing on Friday", "2026-10-28T00:00:00"), "2026-10-30");
  assert.equal(dueFrom("on 5/11", "2026-10-28T00:00:00"), "2026-11-05");
  assert.deepEqual(findActions("Noted", "2026-10-28T00:00:00"), []);
});

test("an export becomes deduped lead and task proposals, none approved, none written", () => {
  const r = readExport("WhatsApp Chat with 1on1 Leads.txt", fixture("sample-export.txt"), { crm, agents, defaultAgentId: 9 });
  assert.equal(r.chat, "1on1 Leads");
  const leads = r.proposals.filter((p) => p.kind === "lead");
  const tasks = r.proposals.filter((p) => p.kind === "task");
  assert.equal(leads.length, 3);
  assert.equal(tasks.length, 2);
  assert.ok(r.proposals.every((p) => p.approved === false));

  const jordan = leads.find((p) => p.summary.startsWith("Jordan Sample"))!;
  assert.equal(jordan.crm, "new");
  assert.match(jordan.summary, /3-bed townhouse to buy/);
  assert.match(jordan.summary, /Maraval/, "the later message about Jordan was merged in");
  assert.equal(jordan.write?.table, "crm_tasks", "no email, so a follow-up task, not a contact row");
  assert.equal(jordan.write?.table === "crm_tasks" && jordan.write.row.assignee_agent_id, 3, "the agent who posted it");

  const chris = leads.find((p) => p.summary.startsWith("Chris Placeholder"))!;
  assert.equal(chris.write?.table, "contact_submissions");
  assert.equal(chris.write?.table === "contact_submissions" && chris.write.row.phone, "+18685550199", "the unsaved sender's number");

  const pat = leads.find((p) => p.crm === "duplicate")!;
  assert.deepEqual(pat.match, { how: "phone", table: "crm_clients", id: "c-1" });
  assert.equal(pat.write, null, "already in the CRM: nothing to create");

  const call = tasks.find((p) => /please call/.test(p.summary))!;
  assert.equal(call.write?.table === "crm_tasks" && call.write.row.assignee_agent_id, 3, "@mentioned agent");
  assert.equal(call.write?.table === "crm_tasks" && call.write.row.due_date, "2026-10-29");
  const viewing = tasks.find((p) => /viewing/.test(p.summary))!;
  assert.equal(viewing.write?.table === "crm_tasks" && viewing.write.row.assignee_agent_id, 9, "nobody named: the default agent");
});

test("a second run over the same export proposes nothing new", () => {
  const first = readExport("chat.txt", fixture("sample-export.txt"), { crm, agents, defaultAgentId: 9 });
  const again = readExport("chat.txt", fixture("sample-export.txt"), { crm, agents, defaultAgentId: 9, seen: new Set(first.proposals.map((p) => p.id)) });
  assert.equal(again.proposals.length, 0);
});

test("without a default agent, unassigned tasks say why they can't be written", () => {
  const r = readExport("chat.txt", fixture("sample-export.txt"), { crm: null, agents: [], defaultAgentId: null });
  assert.ok(r.proposals.filter((p) => p.write?.table === "crm_tasks").every((p) => p.blockers.length > 0));
});

test("reads a .zip export (iPhone's _chat.txt)", () => {
  const zip = writeZip([
    { name: "_chat.txt", data: fixture("sample-export.txt") },
    { name: "00000012-PHOTO-2026-10-28.jpg", data: Buffer.from("not really a photo") },
  ]);
  assert.equal(chatTextFromZip(zip), fixture("sample-export.txt").toString("utf8"));
  const r = readExport("WhatsApp Chat - 1on1 Leads.zip", zip, { crm, agents, defaultAgentId: 9 });
  assert.equal(r.chat, "1on1 Leads");
  assert.equal(r.proposals.filter((p) => p.kind === "lead").length, 3);
});

test("a Trinidad region named in a brief is a region: North east to central is North East and Central, never the Port of Spain group", () => {
  const brief = "commercial building for sale to op3n a supermarket. North east to central. Budget $7 M";
  assert.deepEqual(findAreas(brief), ["North East", "Central"]);
  assert.deepEqual(leadFacts(brief).areas, ["North East", "Central"]);
  assert.deepEqual(findAreas("North-east to central"), ["North East", "Central"]);
  assert.deepEqual(findAreas("North East to Central"), ["North East", "Central"]);
  assert.deepEqual(findAreas("Northeast"), ["North East"]);
  assert.deepEqual(findAreas("North west"), ["North West"]);
  assert.deepEqual(findAreas("Sangre Grande, North East"), ["Sangre Grande", "North East"]);
  assert.deepEqual(findAreas("central Trinidad"), ["Central"]);
  assert.deepEqual(findAreas("in central locations"), ["Central locations"]);
  assert.deepEqual(findAreas("central port of spain"), ["Central locations"]);
  assert.deepEqual(findAreas("central Woodbrook"), ["Woodbrook"], "a named place wins over the bare region");
  assert.deepEqual(findAreas("Trinidad"), ["Trinidad"], "the island alone is still read");
});

test("a bedroom range reads as a range, not its top figure: 2 or 3, 2-3, 2 to 3, 2/3, and the words", () => {
  const range = (text: string) => {
    const i = findInterest(text);
    return [i.bedrooms, i.bedroomsMax];
  };
  assert.deepEqual(range("2 or 3 bedroom apartment or townhouse West only Budget US$1800"), [2, 3]);
  assert.deepEqual(range("2-3 bed house to rent"), [2, 3]);
  assert.deepEqual(range("2–3 bedroom flat"), [2, 3]);
  assert.deepEqual(range("2 to 3 br townhouse"), [2, 3]);
  assert.deepEqual(range("2/3 bd"), [2, 3]);
  assert.deepEqual(range("two or three bedroom"), [2, 3]);
  assert.deepEqual(range("two to three bed"), [2, 3]);
  assert.deepEqual(range("3 or 2 bed"), [2, 3], "the least first");
  assert.deepEqual(range("a 3 bed townhouse to buy"), [3, null], "a single figure has no top");
  assert.deepEqual(range("one bedroom in central"), [1, null]);
  assert.deepEqual(range("a townhouse to buy"), [null, null]);
});

test("intake keeps the range: a 2 or 3 bed ask is 2 to 3 beds on arrival, not 3", () => {
  const f = factsOf("Looking for a 2 or 3 bedroom apartment or townhouse in Maraval to rent, budget 9000");
  assert.equal(f.beds, 2);
  assert.equal(f.bedsMax, 3);
});

test("area aliases from rental posts: POS, Diego, Chag, the west, and building names", () => {
  assert.deepEqual(findAreas("warehouse space in pos"), ["Port of Spain"]);
  assert.deepEqual(findAreas("a FF 1-bed unit for an expat in POS"), ["Port of Spain"]);
  assert.deepEqual(findAreas("in P.O.S."), ["Port of Spain"]);
  assert.ok(findAreas("early diego, glencoe areas").includes("Diego Martin"));
  assert.ok(findAreas("early diego, glencoe areas").includes("Glencoe"));
  assert.deepEqual(findAreas("Diego"), ["Diego Martin"]);
  assert.deepEqual(findAreas("Westmoorings or Diego Martin"), ["Westmoorings", "Diego Martin"], "the full name still wins");
  assert.deepEqual(findAreas("a house in Chag"), ["Chaguanas"]);
  assert.deepEqual(findAreas("usual west, early diego"), ["Diego Martin", "North West"]);
  assert.ok(findAreas("in the usual West areas (Diego, Petit Valley, Westmoorings)").includes("North West"));
  assert.ok(findAreas("anywhere in the west").includes("North West"));
  assert.ok(!findAreas("near The University of the West Indies (UWI), St. Augustine").includes("North West"), "the West Indies is not the west band");
  assert.equal(findAreas("a unit at Bayside")[0], "Bayside");
  assert.equal(findAreas("La Riveira 2 bed")[0], "La Riviera");
  assert.equal(findAreas("La Fontain")[0], "La Fontaine");
  assert.equal(findAreas("The Towers")[0], "The Towers");
  assert.equal(findAreas("City Heights")[0], "City Heights");
  assert.equal(findAreas("Spanish Court to rent")[0], "Spanish Court");
});

test("TH is a townhouse; unit stays an apartment; bedroom shorthand still reads", () => {
  assert.ok(findInterest("The Greens 3 bed TH with rooftop").types.includes("townhouse"));
  assert.equal(findInterest("The Greens 3 bed TH with rooftop").bedrooms, 3);
  assert.ok(!findInterest("The Greens 3 bed TH").types.includes("house"), "TH is not also a house");
  assert.ok(findInterest("3 br, sf or uf unit").types.includes("apartment"));
  assert.equal(findInterest("2bd apartment").bedrooms, 2);
  assert.equal(findInterest("2br , fully furnished").bedrooms, 2);
  assert.deepEqual([findInterest("1-2 bed").bedrooms, findInterest("1-2 bed").bedroomsMax], [1, 2]);
  assert.equal(findInterest("2 bed 2 bath").bedrooms, 2);
});
