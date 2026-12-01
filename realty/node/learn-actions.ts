import { readingOf, type Reading } from "../flow/learn-view.ts";
import { placeTeachOf, placeKey, type PlaceTeach } from "../flow/taught-areas.ts";
import { bareBudgetOf, closestPlace, type PlaceGuess } from "../flow/place-guess.ts";
import { teachQuestionsOf, unknownPlaceList, type TeachQuestion, type TeachQuestionKind, type UnknownPlaceItem } from "../flow/teach-questions.ts";
import { PeriskopeStore } from "./periskope-store.ts";
import { exclusive } from "./periskope-intake.ts";
import { isVague, NotInQueueError, SearchInputError, SearchStore, type SearchRow, type TeachInput } from "./search-store.ts";

/**
 * The Teach page's writes and the "Test how the desk reads this" box (app/api/realty/learn/...). Each one goes through the same
 * store the CLI and the queue use: taught places and pairs (teachAreas), the ignored state (a kind override, as "Not a lead" writes
 * it), and the taught knowledge rows (teach, learnTerm, updateTaught, deleteTaught). Nothing here calls the network or writes to the CRM.
 */

/** The reason an ignored queue item carries: the kind override's reason, as "Not a lead" sets it. */
export const NOT_A_LISTING = "Not a listing";

/** Teaches a place (and its alias, coordinates and nearby pairs) to the taught-area tables. Teachers only (the route checks). */
export function teachPlace(root: string, body: unknown, by: string, at = new Date().toISOString()): PlaceTeach {
  const store = SearchStore.open(root);
  try {
    const r = placeTeachOf(body, store.taughtAreas());
    if (!r.ok) throw new SearchInputError(r.error);
    store.teachAreas(r.file, by, at);
    return r.summary;
  } finally {
    store.close();
  }
}

/** Ignores the given posts: a kind override with status "ignored" each, then the observation rebuilt and the store synced. Lock held by the caller. */
function ignoreMessages(root: string, store: SearchStore, messageIds: readonly string[], by: string, at: string): void {
  const posts = new PeriskopeStore(root);
  for (const messageId of messageIds) posts.setKindOverride({ messageId, status: "ignored", reason: NOT_A_LISTING, by, at });
  posts.reprojectObservation(posts.posts());
  store.sync({ force: true });
}

/**
 * Marks one queue item as not a listing: each of its posts gets a kind override with status "ignored", so the item leaves the open
 * queue (and every other tab), the same state "Not a lead" sets. Then the observation is rebuilt and the store synced. Runs one at a
 * time with the other writers to the post files. NotInQueueError when the id isn't on the queue.
 */
export function ignoreQueueItem(root: string, id: string, by: string, at = new Date().toISOString()): Promise<{ id: string; ignored: true }> {
  return exclusive(() => {
    const store = SearchStore.open(root);
    try {
      ignoreMessages(root, store, store.queuedMessageIds(id), by, at);
      return { id, ignored: true as const };
    } finally {
      store.close();
    }
  });
}

/** How the desk reads a sample, for the preview box: the reading and whether it is too vague to match. No text is returned. */
export function previewText(root: string, text: string): Omit<Reading, "type"> & { vague: boolean } {
  const store = SearchStore.open(root);
  try {
    const { type, ...r } = readingOf(text, store.knownTerms(), store.taughtAreas());
    return { ...r, vague: isVague({ area: r.area, type, price: r.price, listingType: r.listingType }) };
  } finally {
    store.close();
  }
}

/* ---------------- the Teach questions: Yes / No ---------------- */

/** The optional details a teacher types under a question. Each field is checked by answerQuestion; any may be absent. */
export type AnswerDetails = { area?: unknown; development?: unknown; type?: unknown; price?: unknown; currency?: unknown };

/** One answer: a question on a queued post, or a place name (a pending guess, or an unknown place on the list). */
export type AnswerInput =
  | { target: "queue"; id: string; question: TeachQuestionKind; answer: "yes" | "no"; details: AnswerDetails }
  | { target: "place"; name: string; answer: "yes" | "no"; details: AnswerDetails };

/** What an answer did: the saved kind, and whether the queue item is still in the queue. */
export type AnswerResult = { target: "queue" | "place"; question: TeachQuestionKind | "place"; answer: "yes" | "no"; stillQueued: boolean; saved: "alias" | "rule" | "per-post" | "skipped" | "ignored" | "guess-rejected" | "guess-promoted" };

const QUESTION_KINDS: readonly TeachQuestionKind[] = ["place", "budget", "shortlet", "type", "sale_rent", "not_listing"];

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, 80) : null);

/** A request body as an AnswerInput. Throws SearchInputError for a bad shape; the route answers 400. */
export function answerInputOf(body: unknown): AnswerInput {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const answer = o.answer === "yes" || o.answer === "no" ? o.answer : null;
  if (!answer) throw new SearchInputError("Answer yes or no.");
  const details = (o.details && typeof o.details === "object" ? o.details : {}) as AnswerDetails;
  if (o.target === "queue") {
    if (typeof o.id !== "string" || !/^[0-9a-f]{24}$/.test(o.id)) throw new SearchInputError("Send the item id.");
    if (!QUESTION_KINDS.includes(o.question as TeachQuestionKind)) throw new SearchInputError("Send the question this answers.");
    return { target: "queue", id: o.id, question: o.question as TeachQuestionKind, answer, details };
  }
  if (o.target === "place") {
    const name = str(o.name);
    if (!name || name.length < 3) throw new SearchInputError("Send the place name.");
    return { target: "place", name, answer, details };
  }
  throw new SearchInputError("Send the target: queue or place.");
}

/** The area and development a teacher typed. */
function placeDetails(d: AnswerDetails): { area: string | null; development: string | null } {
  return { area: str(d.area), development: str(d.development) };
}

/** A price a teacher typed for one post: a positive figure, in TTD unless USD is named. */
function priceDetails(d: AnswerDetails): { price: number; currency: "TTD" | "USD" } | null {
  const raw = typeof d.price === "number" ? d.price : typeof d.price === "string" ? Number(d.price.replace(/[,\s]/g, "")) : NaN;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return { price: raw, currency: str(d.currency)?.toUpperCase() === "USD" ? "USD" : "TTD" };
}

/**
 * Answers one Teach question. Yes and No save through the same store as the queue: an alias (a term plus its area or development)
 * through teach or learnTerm, a rule (a term plus sale, rent or short let), or a per-post override (a budget reading, a sale or rent,
 * or ignored). Teachers only (the route checks). Runs one at a time with the other writers to the post files.
 */
export function answerQuestion(root: string, input: AnswerInput, by: string, at = new Date().toISOString()): Promise<AnswerResult> {
  return exclusive(() => {
    const store = SearchStore.open(root);
    try {
      return input.target === "place" ? answerName(store, input, by, at) : answerQueued(root, store, input, by, at);
    } finally {
      store.close();
    }
  });
}

/** The guess a place name has: its pending guess, else the closest known place (unless the desk settled it already). Null: no guess. */
export function guessForName(store: SearchStore, name: string): PlaceGuess | null {
  const key = placeKey(name);
  const row = store.guessRow(key);
  if (row?.status === "pending") return { canonical: row.canonical, area: row.area, development: row.development };
  if (row) return null;
  return closestPlace(name, store.placeCandidates());
}

/**
 * A place answer, the same for a queued post and a place name. Yes: the guess's place, or the details' place, saved as an alias. No
 * with details: the correction saved as an alias. No with no details: a guess is refused (not used again), or the name is skipped
 * (not a place, not asked again). A guess is settled whatever the answer: promoted on Yes, rejected on No.
 */
function placeAnswer(
  store: SearchStore,
  p: { snippet: string; guess: PlaceGuess | null; answer: "yes" | "no"; details: AnswerDetails; by: string; at: string },
  save: (area: string | null, development: string | null, text: string) => void,
): Pick<AnswerResult, "saved"> {
  const key = placeKey(p.snippet);
  const detail = placeDetails(p.details);
  const hasDetail = !!(detail.area || detail.development);
  const note = (area: string | null, development: string | null) => `${p.snippet} is in ${area ?? development}`;
  if (p.answer === "yes") {
    const area = hasDetail ? detail.area : (p.guess?.area ?? null);
    const development = hasDetail ? detail.development : (p.guess?.development ?? null);
    if (!area && !development) throw new SearchInputError("Say which area or market this place is in.");
    if (p.guess) store.settleGuess(key, p.snippet, p.guess, "promoted", p.by, p.at);
    save(area, development, note(area, development));
    return { saved: p.guess ? "guess-promoted" : "alias" };
  }
  if (hasDetail) {
    if (p.guess) store.settleGuess(key, p.snippet, p.guess, "rejected", p.by, p.at);
    save(detail.area, detail.development, note(detail.area, detail.development));
    return { saved: "alias" };
  }
  if (p.guess) {
    store.settleGuess(key, p.snippet, p.guess, "rejected", p.by, p.at);
    store.sync({ force: true });
    return { saved: "guess-rejected" };
  }
  store.skipQuestion("place", key, p.by, p.at);
  store.sync({ force: true });
  return { saved: "skipped" };
}

/** A place name from the unknown list or a guess card: saved as a term, no queue item. */
function answerName(store: SearchStore, input: Extract<AnswerInput, { target: "place" }>, by: string, at: string): AnswerResult {
  const guess = guessForName(store, input.name);
  const out = placeAnswer(store, { snippet: input.name, guess, answer: input.answer, details: input.details, by, at }, (area, development, text) => {
    store.learnTerm({ answer: text, term: input.name, area, development }, by);
  });
  return { target: "place", question: "place", answer: input.answer, stillQueued: false, saved: out.saved };
}

/** The questions a queue item's card asks, in order (the card shows the first). The same list the answer route checks against. */
export function questionsOfQueueItem(store: SearchStore, row: SearchRow): TeachQuestion[] {
  return teachQuestionsOf({
    id: row.id,
    text: row.originalText ?? "",
    fields: { area: row.area, development: row.development, type: row.type, price: row.price, currency: row.currency, listingType: row.listingType },
    candidates: store.placeCandidates(),
    pending: new Map(store.pendingGuessRows().map((g) => [g.key, { snippet: g.snippet, canonical: g.canonical, area: g.area, development: g.development }])),
    rejected: new Set(store.rejectedGuessKeys()),
    skips: store.questionSkipSet(),
  });
}

/**
 * The unknown places the Teach page lists: a name seen more than once (unknown-places.jsonl), not junk, not a place the desk knows,
 * not skipped as "not a place", and not a pending guess (a guess has its own question). Busiest first.
 */
export function unknownPlacesOf(root: string, store: SearchStore): UnknownPlaceItem[] {
  const known = store.knownPlaceKeys();
  const skipped = new Set(store.questionSkipSet());
  const pending = new Set(store.pendingGuessRows().map((g) => g.key));
  return unknownPlaceList(new PeriskopeStore(root).unknownPlaces(), {
    known: (key) => known.has(key),
    skipped: (key) => skipped.has(`place:${key}`),
    pending: (key) => pending.has(key),
  });
}

/** The queued post's questions, the same list the card shows. Throws NotInQueueError or SearchInputError. */
function answerQueued(root: string, store: SearchStore, input: Extract<AnswerInput, { target: "queue" }>, by: string, at: string): AnswerResult {
  const row = store.queueRow(input.id);
  if (!row) throw new NotInQueueError("That item isn't in the needs-explanation queue.");
  const messageIds = store.queuedMessageIds(input.id);
  const text = row.originalText ?? "";
  const q = questionsOfQueueItem(store, row).find((x) => x.kind === input.question);
  if (!q) throw new SearchInputError("That question isn't asked of this post.");
  const done = (saved: AnswerResult["saved"]): AnswerResult => ({ target: "queue", question: input.question, answer: input.answer, stillQueued: !!store.queueRow(input.id), saved });
  const perPost = (patch: { price?: number; currency?: "TTD" | "USD"; listingType?: "sale" | "rent" }) => {
    const posts = new PeriskopeStore(root);
    for (const messageId of messageIds) posts.setKindOverride({ messageId, ...patch, by, at });
    posts.reprojectObservation(posts.posts());
    store.sync({ force: true });
  };
  const yes = input.answer === "yes";

  switch (input.question) {
    case "place": {
      if (!q.snippet) throw new SearchInputError("That question isn't asked of this post.");
      const out = placeAnswer(store, { snippet: q.snippet, guess: q.guess, answer: input.answer, details: input.details, by, at }, (area, development, answer) => {
        store.teach(input.id, { answer, term: q.snippet, area, development }, by);
      });
      return done(out.saved);
    }
    case "budget": {
      const bare = bareBudgetOf(text);
      if (yes) {
        if (!bare) throw new SearchInputError("That budget isn't in this post any more.");
        perPost({ price: Math.round(bare.figure * 1_000_000), currency: bare.currency });
        return done("per-post");
      }
      const typed = priceDetails(input.details);
      if (typed) {
        perPost({ price: typed.price, currency: typed.currency });
        return done("per-post");
      }
      store.skipQuestion("budget", input.id, by, at);
      store.sync({ force: true });
      return done("skipped");
    }
    case "shortlet": {
      if (!q.snippet) throw new SearchInputError("That question isn't asked of this post.");
      if (yes) {
        store.teach(input.id, { answer: `${q.snippet} is a short let`, term: q.snippet, listingType: "shortlet" }, by);
        return done("rule");
      }
      store.skipQuestion("shortlet", placeKey(q.snippet), by, at);
      store.sync({ force: true });
      return done("skipped");
    }
    case "type": {
      if (!q.snippet) throw new SearchInputError("That question isn't asked of this post.");
      const type = str(input.details.type);
      if (yes || type) {
        store.teach(input.id, { answer: `${q.snippet} is a property type`, term: q.snippet, type: type ?? q.snippet }, by);
        return done("alias");
      }
      store.skipQuestion("type", input.id, by, at);
      store.sync({ force: true });
      return done("skipped");
    }
    case "sale_rent": {
      perPost({ listingType: yes ? "sale" : "rent" });
      return done("per-post");
    }
    case "not_listing": {
      if (yes) {
        ignoreMessages(root, store, messageIds, by, at);
        return done("ignored");
      }
      store.skipQuestion("not_listing", input.id, by, at);
      store.sync({ force: true });
      return done("skipped");
    }
  }
}

/** A PATCH body as a patch: only the fields it names change. */
export function taughtPatchOf(body: unknown): Partial<TeachInput> {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  const patch: Partial<TeachInput> = {};
  if ("answer" in o) patch.answer = s(o.answer) ?? "";
  if ("term" in o) patch.term = s(o.term);
  if ("area" in o) patch.area = s(o.area);
  if ("development" in o) patch.development = s(o.development);
  if ("type" in o) patch.type = s(o.type);
  if ("listingType" in o) patch.listingType = s(o.listingType);
  return patch;
}

/** Edits one past answer. Teachers only (the route checks). NotTaughtError for a seeded row or an unknown id. */
export function editTaught(root: string, id: number, patch: Partial<TeachInput>, by: string) {
  const store = SearchStore.open(root);
  try {
    return store.updateTaught(id, patch, by);
  } finally {
    store.close();
  }
}

/** Deletes one past answer. Teachers only (the route checks). NotTaughtError for a seeded row or an unknown id. */
export function removeTaught(root: string, id: number) {
  const store = SearchStore.open(root);
  try {
    return store.deleteTaught(id);
  } finally {
    store.close();
  }
}

