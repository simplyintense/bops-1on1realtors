import assert from "node:assert/strict";
/// <reference path="../node/node-sqlite.d.ts" />
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentMayReach } from "../../lib/gate.ts";
import { bareBudgetOf, isJunkPlaceName, placeSnippets, primarySnippet, shortLetWordingOf } from "../flow/place-guess.ts";
import { placeQuestionText, teachQuestionsOf, type TeachQuestionInput } from "../flow/teach-questions.ts";
import { answerQuestion, previewText, questionsOfQueueItem, teachPlace, unknownPlacesOf } from "../node/learn-actions.ts";
import { highlightParts } from "../flow/learn-view.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { supplyListingOf } from "../node/automatch-client.ts";
import { SearchStore, syncFromJsonl, type SearchRow } from "../node/search-store.ts";
import { interpret, postRecordOf } from "../flow/periskope.ts";
import { unknownPlaceHints } from "../flow/observe.ts";

/**
 * The Teach questions (realty/flow/teach-questions.ts, place-guess.ts) and their answers (realty/node/learn-actions.ts answerQuestion):
 * the one question a card asks, the Yes and No saves, the unknown places list, and the guess lifecycle (a pending guess matches, a No
 * stops it, a Yes teaches it). Invented places, people and numbers only. No network.
 */

const BY = "teacher@1on1.example";
const SENT = "2026-11-20T12:00:00.000Z";
const root = () => mkdtempSync(join(tmpdir(), "teach-questions-"));

/** One invented post, as the stored record the desk reads. */
const stored = (body: string, id: string) =>
  postRecordOf({
    message: { messageId: id, chatId: "group-1@g.us", sender: "18685550101@c.us", senderName: "Test Agent", chatName: "Invented Group A", body, hasText: true, textOnly: true, fromMe: false, mediaUrls: [], sentAt: SENT },
    phone: "+18685550101",
    interpretation: interpret(body),
    sentAt: SENT,
  });

/** Adds posts to the store's files (a later post with the same id replaces it), then rebuilds the search tables. */
function seed(r: string, posts: [string, string][]): void {
  const store = new PeriskopeStore(r);
  const incoming = posts.map(([body, id]) => stored(body, id));
  const ids = new Set(incoming.map((p) => p.messageId));
  store.reprojectObservation([...store.posts().filter((p) => !ids.has(p.messageId)), ...incoming]);
  syncFromJsonl(r);
}

/** Runs one read against the search store at root, then closes it. */
function inStore<T>(r: string, fn: (s: SearchStore) => T): T {
  const s = SearchStore.open(r);
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

/** The queue row whose text contains the words, or throws. */
function queued(r: string, words: string): SearchRow {
  const row = inStore(r, (s) => s.search({ kind: "vague", limit: 500 }).rows.find((x) => (x.originalText ?? "").includes(words)));
  if (!row) throw new Error(`no queue row for ${words}`);
  return row;
}

/** Any row on either side (supply or demand) whose text contains the words. */
function visible(r: string, words: string): SearchRow | undefined {
  return inStore(r, (s) => [...s.search({ kind: "supply", limit: 500 }).rows, ...s.search({ kind: "demand", limit: 500 }).rows].find((x) => (x.originalText ?? "").includes(words)));
}

/** A question input built from a queue item, the way the page builds it. */
function questionsFor(r: string, words: string) {
  return inStore(r, (s) => questionsOfQueueItem(s, queued(r, words)));
}

/* ---------------- 1. Columbus Circle ---------------- */

test("Columbus Circle: the snippet is the whole name, a place question, and no parent is invented", () => {
  const text = "House in Columbus circle for rent";
  assert.deepEqual(placeSnippets(text), ["Columbus Circle"], "the whole name, not Circle alone");
  assert.equal(isJunkPlaceName("Columbus Circle"), false);
  // The parser reads this as a bare advert (no listing words), so the question is asked from the text and its stored fields.
  const qs = teachQuestionsOf({ ...input(), text, fields: { area: null, development: null, type: "house", price: null, currency: null, listingType: "rent" } });
  assert.equal(qs[0]?.kind, "place");
  assert.equal(qs[0]?.snippet, "Columbus Circle");
  assert.equal(qs[0]?.guess, null, "no known place is close enough to guess a parent");
  assert.equal(qs[0]?.question, 'Is "Columbus Circle" a place we should learn?');
});

/* ---------------- 2. Harbour View ---------------- */

test("Harbour View: the name is extracted from both wordings, is not junk, and a Yes with an area teaches it", async () => {
  const r = root();
  const a = "RENTAL SEARCH!!!! Looking for a Harbour View 2nd, 3rd or 4th floor.";
  const b = "*HARBOUR VIEW for RENT*";
  assert.deepEqual(placeSnippets(a), ["Harbour View"]);
  assert.deepEqual(placeSnippets(b), ["Harbour View"]);
  assert.equal(isJunkPlaceName("Harbour View"), false);
  seed(r, [[a, "h-1"], [b, "h-2"]]);
  const row = queued(r, "Harbour View 2nd");
  const out = await answerQuestion(r, { target: "queue", id: row.id, question: "place", answer: "yes", details: { area: "Westmoorings" } }, BY);
  assert.equal(out.saved, "alias");
  assert.equal(previewText(r, "Harbour View apartment for rent, TTD 8,000 a month").area, "Westmoorings");
  assert.equal(previewText(r, "Harbour View apartment for rent, TTD 8,000 a month").vague, false, "the saved area reads on the next post");
  assert.equal(visible(r, "RENTAL SEARCH")?.area, "Westmoorings", "the queued post reads it too, and leaves the queue");
  assert.equal(inStore(r, (s) => s.taught()).find((t) => t.term === "harbour view")?.area, "Westmoorings");
});

test("a Yes on a place with no guess needs an area or market: 400 without one, nothing saved", async () => {
  const r = root();
  seed(r, [["RENTAL SEARCH!!!! Looking for a Harbour View 2nd floor.", "h-3"]]);
  const row = queued(r, "Harbour View 2nd");
  await assert.rejects(answerQuestion(r, { target: "queue", id: row.id, question: "place", answer: "yes", details: {} }, BY), /Say which area or market/);
  assert.equal(inStore(r, (s) => s.taught()).length, 0);
});

/* ---------------- 3. Budget 2.7 ---------------- */

test("Budget 2.7 is asked as TT$2.7 million, and a Yes applies 2,700,000 TTD to that post only", async () => {
  const r = root();
  const a = "Looking for: House With A Pool In a very good/safe neighborhood Budget 2.7";
  const b = "Looking for a house in a quiet area, budget 2.7 is too low";
  assert.deepEqual(bareBudgetOf(a), { snippet: "Budget 2.7", figure: 2.7, currency: "TTD" });
  seed(r, [[a, "b-1"], [b, "b-2"]]);
  const qs = questionsFor(r, "Budget 2.7");
  const budget = qs.find((q) => q.kind === "budget");
  assert.equal(budget?.question, 'Does "Budget 2.7" mean TT$2.7 million?');
  const row = queued(r, "Budget 2.7");
  await answerQuestion(r, { target: "queue", id: row.id, question: "budget", answer: "yes", details: {} }, BY);
  assert.equal(visible(r, "Budget 2.7")?.price, 2_700_000);
  assert.equal(visible(r, "Budget 2.7")?.currency, "TTD");
  assert.equal(inStore(r, (s) => s.knownTerms()).some((t) => t.term === "2.7"), false, "no global term for 2.7");
  const other = queued(r, "budget 2.7 is too low");
  assert.equal(other.price, null, "the second post is unchanged");
});

test("a No on the budget question with a typed figure saves that figure on the post only", async () => {
  const r = root();
  seed(r, [["Looking for: House With A Pool In a very good/safe neighborhood Budget 2.7", "b-3"]]);
  const row = queued(r, "Budget 2.7");
  await answerQuestion(r, { target: "queue", id: row.id, question: "budget", answer: "no", details: { price: "350,000", currency: "TTD" } }, BY);
  assert.equal(visible(r, "Budget 2.7")?.price, 350_000);
});

/* ---------------- 4. 3 week rental ---------------- */

test("'3 week rental' asks whether it is a short let; Yes makes the wording a short let, so it is not vague", async () => {
  const r = root();
  const body = "LOOKING FOR A 3 WEEK RENTAL FROM THE 21ST JAN 2027. FOR 3 LADIES FROM CANADA IT HAS TO BE CLOSE TO THE FALLS";
  assert.equal(shortLetWordingOf(body), "3 WEEK RENTAL");
  seed(r, [[body, "s-1"]]);
  const qs = questionsFor(r, "3 WEEK RENTAL");
  assert.equal(qs[0]?.kind, "shortlet");
  assert.equal(qs[0]?.question, 'Is a "3 week rental" a short let?');
  await answerQuestion(r, { target: "queue", id: queued(r, "3 WEEK RENTAL").id, question: "shortlet", answer: "yes", details: {} }, BY);
  assert.equal(previewText(r, "Looking for a 3 week rental in Port of Spain").listingType, "shortlet");
  assert.equal(visible(r, "3 WEEK RENTAL")?.listingType, "shortlet");
});

/* ---------------- 5. Champ Fleurs ---------------- */

test("Champ Fleurs: extracted from the caps wording and the typo; a Yes with an area teaches it; a teacher note does not", async () => {
  const r = root();
  const caps = "CONDOS FOR SALE | THE GEORGES, CHAMP FLEURS";
  const typo = "2 bed condo in champ fleur TTD 3,000,000";
  assert.equal(primarySnippet(placeSnippets(caps)), "Champ Fleurs");
  assert.equal(primarySnippet(placeSnippets(typo)), "Champ Fleur");
  assert.equal(isJunkPlaceName("Champ Fleurs"), false);
  seed(r, [[caps, "cf-1"], [typo, "cf-2"]]);
  const q = questionsFor(r, "CHAMP FLEURS")[0];
  assert.equal(q?.kind, "place");
  assert.equal(q?.snippet, "Champ Fleurs");

  // A teacher's note with no place in it is kept as a note, and teaches no place.
  const itemId = queued(r, "CHAMP FLEURS").id;
  const note = inStore(r, (s) => s.teach(itemId, { answer: "look up where this location is and learn it" }, BY));
  assert.equal(note.saved, "note", "a note with no term is not a place");
  assert.equal(note.stillVague, true, "the post is still in the queue");
  assert.equal(inStore(r, (s) => s.knownTerms()).some((t) => t.term.includes("champ")), false);

  // The Yes with an area teaches the name, so a later post in the same place reads it.
  await answerQuestion(r, { target: "queue", id: queued(r, "CHAMP FLEURS").id, question: "place", answer: "yes", details: { area: "Westmoorings" } }, BY);
  assert.equal(inStore(r, (s) => s.knownTerms()).find((t) => t.term === "champ fleurs")?.area, "Westmoorings");
});

test("a later post spelled 'Champs Fleurs' resolves to the taught place for matching, as a guess until a teacher confirms", async () => {
  const r = root();
  seed(r, [["CONDOS FOR SALE | THE GEORGES, CHAMP FLEURS", "cf-3"]]);
  await answerQuestion(r, { target: "queue", id: queued(r, "CHAMP FLEURS").id, question: "place", answer: "yes", details: { area: "Westmoorings" } }, BY);
  seed(r, [["3 bed condo for sale in Champs Fleurs TTD 2,900,000", "cf-4"]]);
  const later = visible(r, "Champs Fleurs");
  assert.ok(later, "the later post is on the desk");
  assert.equal(later?.area, null, "the parser's area is still empty: a guess is not a parsed place");
  assert.equal(later?.matchArea, "Westmoorings", "matching uses the taught area");
  assert.equal(supplyListingOf(later!)?.area, "Westmoorings");
  assert.equal(supplyListingOf(later!)?.areaGuess, true, "a guessed area is flagged so no alert says it as fact");
});

test("the card marks the snippet in the post text, whatever its case, and only whole words", () => {
  assert.deepEqual(highlightParts("CONDOS FOR SALE | THE GEORGES, CHAMP FLEURS", "Champ Fleurs"), [
    { text: "CONDOS FOR SALE | THE GEORGES, ", hit: false },
    { text: "CHAMP FLEURS", hit: true },
  ]);
  assert.deepEqual(highlightParts("House in Columbus Circle", "Circ"), [{ text: "House in Columbus Circle", hit: false }], "a part of a word is not a hit");
  assert.equal(highlightParts("House in Columbus Circle", "Columbus Circle").filter((p) => p.hit).length, 1);
});

/* ---------------- 6. Junk and the unknown list ---------------- */

test("junk names are never unknown places: rooms, features, compass words, addresses and class words", () => {
  for (const name of ["Primary Bedroom", "Secondary Bedrooms", "Closet", "East", "Lot 15 The Buoys", "Cor. King Street", "Agricultural Commercial Land", "Walk-in Closet"]) {
    assert.equal(isJunkPlaceName(name), true, name);
  }
  for (const name of ["Columbus Circle", "Harbour View", "Champ Fleurs", "Champs Fleurs", "Bacolet", "Otaheite", "Talparo", "Orange Hill"]) {
    assert.equal(isJunkPlaceName(name), false, name);
  }
  assert.deepEqual(unknownPlaceHints("Walk-in Closet in Primary Bedroom"), []);
  assert.deepEqual(unknownPlaceHints("Lot 15 The Buoys for sale"), []);
  assert.deepEqual(unknownPlaceHints("House in the lush Rincon Valley 3 bed"), ["Rincon Valley"]);
});

test("the unknown places list shows names seen more than once, never junk, and not the ones already known", () => {
  const r = root();
  const posts = new PeriskopeStore(r);
  const at = "2026-11-20T12:00:00.000Z";
  posts.noteUnknownPlaces(["Closet", "Closet", "Primary Bedroom", "Primary Bedroom", "East", "East", "East", "Lot 15 The Buoys", "Lot 15 The Buoys", "Cor. King Street", "Cor. King Street", "Agricultural Commercial Land", "Agricultural Commercial Land", "Harbour View", "Harbour View", "Champ Fleurs", "Bacolet"], at);
  seed(r, [["Anything in Westmoorings for rent", "u-1"]]);
  const list = inStore(r, (s) => unknownPlacesOf(r, s));
  assert.deepEqual(list.map((x) => x.name), ["Harbour View"], "junk, once-seen and known names are left out");
  assert.equal(list[0]?.count, 2);
});

/* ---------------- 7. The guess lifecycle ---------------- */

test("a clear post with a typo of a taught place is matched by a guess; a No with no details stops it; a Yes teaches it", async () => {
  const r = root();
  teachPlace(r, { name: "Rincon Valley", market: "East–West Corridor" }, BY);
  const body = "FOR RENT | 2 bed house in Rincon Vally TTD 8,000 a month";
  seed(r, [[body, "g-1"]]);

  // The post is clear (type and price), so it is on the desk now, and its guess is stored as pending.
  const row = visible(r, "Rincon Vally");
  assert.ok(row, "a clear post with a guessed place is on the desk");
  assert.equal(row?.area, null, "the parsed area stays empty");
  assert.equal(row?.matchArea, "Rincon Valley", "the matcher uses the guess");
  const pending = inStore(r, (s) => s.pendingGuessRows());
  assert.equal(pending.length, 1);
  assert.equal(placeQuestionText(pending[0]!.snippet, { canonical: pending[0]!.canonical, area: pending[0]!.area, development: null }), 'We guessed "Rincon Vally" is in Rincon Valley, right?');

  // No with no details: the guess is refused, the matcher stops using it, and the same bad guess is not offered again.
  const no = await answerQuestion(r, { target: "place", name: "Rincon Vally", answer: "no", details: {} }, BY);
  assert.equal(no.saved, "guess-rejected");
  assert.equal(visible(r, "Rincon Vally")?.matchArea ?? null, null, "no longer used in matching");
  assert.equal(inStore(r, (s) => s.pendingGuessRows()).length, 0);
  seed(r, [["3 bed house for sale in Rincon Vally TTD 2,000,000", "g-2"]]);
  assert.equal(visible(r, "3 bed house for sale")?.matchArea ?? null, null, "the same bad guess is not reapplied");
});

test("a Yes on a guess promotes it to a taught alias; it then reads as a taught place, not a guess", async () => {
  const r = root();
  seed(r, [["FOR RENT | 2 bed house in Westmorings TTD 8,000 a month", "g-3"]]);
  const pending = inStore(r, (s) => s.pendingGuessRows());
  assert.equal(pending.length, 1, "a close spelling of a gazetteer place is a pending guess");
  assert.equal(pending[0]?.canonical, "Westmoorings");
  assert.equal(inStore(r, (s) => s.knownTerms()).some((t) => t.term === "westmorings"), false, "not taught yet");
  await answerQuestion(r, { target: "place", name: "Westmorings", answer: "yes", details: {} }, BY);
  assert.equal(inStore(r, (s) => s.taught()).find((t) => t.term === "westmorings")?.area, "Westmoorings", "now a taught alias");
  assert.equal(visible(r, "Westmorings")?.area, "Westmoorings", "reads as a parsed place");
  assert.equal(inStore(r, (s) => s.pendingGuessRows()).length, 0, "no longer a guess");
});

test("a No with details saves the correction as the alias, and the matcher reads it", async () => {
  const r = root();
  teachPlace(r, { name: "Rincon Valley", market: "East–West Corridor" }, BY);
  seed(r, [["FOR RENT | 2 bed house in Rincon Vally TTD 8,000 a month", "g-4"]]);
  const out = await answerQuestion(r, { target: "place", name: "Rincon Vally", answer: "no", details: { area: "Rincon Valley" } }, BY);
  assert.equal(out.saved, "alias");
  assert.equal(visible(r, "Rincon Vally")?.area, "Rincon Valley");
});

test("a guess the desk made for a development applies its parent area, and keeps the development's name", () => {
  const r = root();
  seed(r, [["2 bed apartment for sale in La Fontane TTD 1,500,000", "g-5"]]);
  const row = visible(r, "La Fontane");
  assert.equal(row?.matchArea, "La Fontaine", "the development is matched by its name, through its own parent rules");
  assert.equal(row?.area, null);
});

/* ---------------- 8. Privacy and the gate ---------------- */

test("the answer route is teacher-only, and its path is in the gate", () => {
  assert.equal(agentMayReach("/api/realty/learn/answer", "POST"), false, "an agent may not answer");
  assert.equal(agentMayReach("/api/realty/learn/answer", "POST", { teacher: true }), true, "a teacher may");
  assert.equal(agentMayReach("/api/realty/learn/answer", "GET", { teacher: true }), false, "POST only");
});

test("the answer route and its messages never name a group, a product or a person", () => {
  const src = readFileSync(new URL("../../app/api/realty/learn/answer/route.ts", import.meta.url), "utf8");
  const msgs = [...readFileSync(new URL("../node/learn-actions.ts", import.meta.url), "utf8").matchAll(/SearchInputError\("([^"]*)"\)/g)].map((m) => m[1]);
  assert.ok(msgs.length >= 4);
  // The copy a staff member can read: the error messages and the route's string literals (not code, imports or comments).
  const body = src.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const literals = [...body.matchAll(/"([^"\n]*)"/g)].map((m) => m[1] ?? "");
  for (const m of [...msgs, ...literals]) assert.doesNotMatch(m, /periskope|bops|whatsapp|group name|miles|\bCC\b|\bBCC\b/i);
});

test("the guess and question copy is plain: no group name, no product name", () => {
  const texts = [
    queryText(teachQuestionsOf({ ...input(), text: "House in Columbus circle for rent" })),
    placeQuestionText("Rincon Vally", { canonical: "Rincon Valley", area: "Rincon Valley", development: null }),
    placeQuestionText("Harbour View", null),
  ];
  for (const t of texts) assert.doesNotMatch(t, /periskope|bops|whatsapp|miles|\bCC\b|\bBCC\b|invented group/i);
});

test("agent-feedback.ts still exports learnFromFeedback exactly as in this PR (its file is unchanged)", () => {
  const bytes = readFileSync(new URL("../flow/agent-feedback.ts", import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "ffdf1e7e4daa5e59ae3c0a129bd39f91ab6b653d7e7ad81b1227f51914f50d21");
});

/** The text a question list carries, for the copy check. */
function queryText(qs: { question: string }[]): string {
  return qs.map((q) => q.question).join("\n");
}
/** A minimal empty input for the question helper (no fields, no queue). */
function input(): Omit<TeachQuestionInput, "text"> {
  return { id: "0".repeat(24), fields: { area: null, development: null, type: null, price: null, currency: null, listingType: null }, candidates: [], pending: new Map(), rejected: new Set(), skips: new Set() };
}
