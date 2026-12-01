import { closestPlace, guessedInPlace, bareBudgetOf, isJunkPlaceName, placeSnippets, primarySnippet, shortLetWordingOf, unreadTypeWordOf, type PlaceCandidate, type PlaceGuess } from "./place-guess.ts";
import { placeKey } from "./taught-areas.ts";

/**
 * The one-line questions a Teach card asks about a queued post, pure. Each question is a yes-or-no a teacher can answer in a click:
 *   place      an unknown place name ("Is "Harbour View" a place we should learn?"), or the desk's guess at it
 *   budget     a decimal budget with no currency ("Does "Budget 2.7" mean TT$2.7 million?"): applies to that post only
 *   shortlet   short-stay wording stored as a long let ("Is a "3 week rental" a short let?")
 *   type       a property word the parser doesn't read ("Is "duplex" a property type we should learn?")
 *   sale_rent  a price with no sale or rent word ("Is this for sale at TT$2,500,000?"): applies to that post only
 *   not_listing  chatter or a bare advert; also the last question, so every card has one
 * The order is the order of the list: the page shows the first. The answer route recomputes the list and takes the kind it is given,
 * so a client never sends a snippet of its own.
 */

export type TeachQuestionKind = "place" | "budget" | "shortlet" | "type" | "sale_rent" | "not_listing";

export type TeachQuestion = {
  kind: TeachQuestionKind;
  /** The text the question is about (a place name, a budget, a short-let wording, a type word). Null for sale_rent and not_listing. */
  snippet: string | null;
  /** The desk's guess at a place, when it has one. The question says so. */
  guess: PlaceGuess | null;
  question: string;
};

/** The queued post's stored fields the questions read. */
export type QuestionFields = {
  area: string | null;
  development: string | null;
  type: string | null;
  price: number | null;
  currency: string | null;
  listingType: string | null;
};

/** A question the teacher has already answered in a way that stops it being asked: "place:<key>", "budget:<id>", and so on. */
export type QuestionSkips = ReadonlySet<string>;

export type TeachQuestionInput = {
  id: string;
  text: string;
  fields: QuestionFields;
  /** The known place names, for a fuzzy guess (see placeCandidates). */
  candidates: readonly PlaceCandidate[];
  /** The pending guess for a place key (its matching area), from the store. */
  pending: ReadonlyMap<string, PlaceGuess & { snippet: string }>;
  /** Place keys the teacher said are not a place we can guess (a rejected guess stays a question, but not a guess). */
  rejected: ReadonlySet<string>;
  skips: QuestionSkips;
};

/** The place key a question's snippet is stored under. */
export const questionKeyOf = (kind: TeachQuestionKind, snippet: string | null, id: string): string =>
  kind === "place" || kind === "shortlet" ? `${kind}:${placeKey(snippet ?? "")}` : `${kind}:${id}`;

/** The question text for a place name, with its guess when there is one: the same wording on the card and in the unknown-places list. */
export function placeQuestionText(snippet: string, guess: PlaceGuess | null): string {
  return guess ? `We guessed "${snippet}" is in ${guessedInPlace(guess)}, right?` : `Is "${snippet}" a place we should learn?`;
}

const money = (n: number, currency: string | null) => `${currency === "USD" ? "US$" : "TT$"}${n.toLocaleString("en-US")}`;

/** Every question that applies to one queued post, in priority order. Skipped questions are left out. Never empty: not_listing is last. */
export function teachQuestionsOf(input: TeachQuestionInput): TeachQuestion[] {
  const { id, text, fields, skips } = input;
  const out: TeachQuestion[] = [];
  const unplaced = !fields.area && !fields.development;

  // (a) an unknown place name, with the desk's guess when it has one.
  if (unplaced) {
    const snippets = placeSnippets(text).filter((s) => !skips.has(`place:${placeKey(s)}`));
    const snippet = primarySnippet(snippets);
    if (snippet) {
      const key = placeKey(snippet);
      const pend = input.pending.get(key) ?? null;
      const guess: PlaceGuess | null = pend ?? (input.rejected.has(key) ? null : closestPlace(snippet, input.candidates));
      out.push({ kind: "place", snippet, guess, question: placeQuestionText(snippet, guess) });
    }
  }

  // (b) a decimal budget with no currency and no price the parser read.
  const bare = bareBudgetOf(text);
  if (bare && fields.price == null && !skips.has(questionKeyOf("budget", bare.snippet, id))) {
    const cur = bare.currency === "USD" ? "US$" : "TT$";
    out.push({ kind: "budget", snippet: bare.snippet, guess: null, question: `Does "${bare.snippet}" mean ${cur}${bare.figure} million?` });
  }

  // (c) short-stay wording on a long let.
  const wording = shortLetWordingOf(text);
  if (wording && fields.listingType !== "shortlet" && !skips.has(questionKeyOf("shortlet", wording, id))) {
    out.push({ kind: "shortlet", snippet: wording, guess: null, question: `Is a "${wording.toLowerCase()}" a short let?` });
  }

  // (d) a property word the parser doesn't read as a type.
  const typeWord = unreadTypeWordOf(text);
  if (!fields.type && typeWord && !skips.has(questionKeyOf("type", typeWord, id))) {
    out.push({ kind: "type", snippet: typeWord, guess: null, question: `Is "${typeWord}" a property type we should learn?` });
  }

  // (e) a price and no sale or rent word.
  if (!fields.listingType && fields.price != null && !skips.has(questionKeyOf("sale_rent", null, id))) {
    out.push({ kind: "sale_rent", snippet: null, guess: null, question: `Is this for sale at ${money(fields.price, fields.currency)}? No means it is a rent.` });
  }

  // (f) not a listing: always last, so every card has a question.
  if (!skips.has(questionKeyOf("not_listing", null, id))) {
    out.push({ kind: "not_listing", snippet: null, guess: null, question: "Is this post not a listing?" });
  }
  return out;
}

/** The one question a card asks: the first of teachQuestionsOf (never empty: not_listing is last, unless it was skipped). */
export function teachQuestionOf(input: TeachQuestionInput): TeachQuestion | null {
  return teachQuestionsOf(input)[0] ?? null;
}

/** An unknown place on the Teach page (seen more than once, not junk, not taught or skipped). */
export type UnknownPlaceItem = { name: string; key: string; count: number; lastSeenAt: string };

/**
 * The unknown places a teacher should see: names seen more than once, not junk, not known, not skipped, and not already a pending
 * guess (a guess has its own question). Busiest first. Pure: the caller passes the rows and the three lookups.
 */
export function unknownPlaceList(
  rows: readonly { name: string; count: number; lastSeenAt: string }[],
  opts: { known: (key: string) => boolean; skipped: (key: string) => boolean; pending: (key: string) => boolean },
): UnknownPlaceItem[] {
  const out: UnknownPlaceItem[] = [];
  for (const r of rows) {
    const key = placeKey(r.name);
    if (r.count <= 1 || !key || isJunkPlaceName(r.name)) continue;
    if (opts.known(key) || opts.skipped(key) || opts.pending(key)) continue;
    if (out.some((x) => x.key === key)) continue;
    out.push({ name: r.name, key, count: r.count, lastSeenAt: r.lastSeenAt });
  }
  return out.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
