import { AREAS, DEVELOPMENTS, developmentOf } from "../extract.ts";
import type { KnownTerm } from "./knowledge.ts";
import { placeKey, type TaughtAreas } from "./taught-areas.ts";

/**
 * Place names in post text, pure: the snippets a post names after in, at, near, around, off, for, along or within (or at the start of
 * a clause), the junk filter that keeps rooms, features, compass words, addresses and non-places out, and a fuzzy match of a snippet
 * to a known place (the gazetteer, the taught places and aliases, and the knowledge terms). A confident match is a pending guess:
 * the matcher may use its area, but nothing says the post "is in" it until a teacher confirms. No network, no node:*, no next.
 */

/** Words no place name is. The unknown-places list and the guesses drop these (the teach page's skip list, as the old observe.ts kept it). */
export const SKIP_HINTS = new Set(
  [
    "Search", "Budget", "Trinidad", "Tobago", "WhatsApp", "Anyone", "Someone", "Please", "Hello", "Good", "Hi",
    "Need", "Looking", "Client", "Agent", "Agents", "Thanks", "Thank", "Available", "Listing", "Price", "Contact",
    "Call", "Today", "Tomorrow", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
    "Sale", "Rent", "Bedroom", "Bedrooms", "Apartment", "House", "Townhouse", "Unit", "Units", "Ttd", "Usd",
  ].map((s) => s.toLowerCase()),
);

/** Rooms and features of a home: a name with one of these is not a place ("Primary Bedroom", "Walk-in Closet"). */
const ROOM_WORDS = new Set(["bedroom", "bedrooms", "bathroom", "bathrooms", "bath", "baths", "closet", "closets", "kitchen", "kitchens", "living", "dining", "room", "rooms", "toilet", "laundry", "pantry", "balcony", "balconies", "patio", "garage", "carport", "pool", "parking", "terrace", "verandah", "yard", "storage", "master", "primary", "secondary", "walk", "lounge", "study", "den", "suite", "suites"]);

/** Compass words: "East" on its own says nothing about where a place is. */
const COMPASS_WORDS = new Set(["north", "south", "east", "west", "northeast", "northwest", "southeast", "southwest"]);

/** Property classes and land words: "Agricultural Commercial Land" is a kind of land, not a place. */
const CLASS_WORDS = new Set(["agricultural", "commercial", "residential", "industrial", "land", "lands", "lot", "lots", "acre", "acres", "building", "buildings", "office", "offices", "warehouse", "warehouses", "shop", "shops", "plot", "plots", "parcel", "parcels"]);

/** A name that opens like an address: "Lot 15", "Cor. King Street", "Corner of ...". */
const ADDRESS_START = new Set(["lot", "lots", "cor", "corner", "no", "number", "block", "plot", "parcel", "unit", "apt"]);
/** A name that ends like a street: "King Street", "Eastern Main Road". Two or more words. */
const ADDRESS_END = new Set(["street", "road", "rd", "avenue", "ave", "lane", "ln", "drive", "dr", "trace", "boulevard", "blvd", "highway", "hwy", "crescent", "way", "close"]);

/** Countries and cities people name when they say where a client is from. Never a listing's place. */
const NOT_PLACES = new Set(["canada", "usa", "us", "america", "united states", "uk", "england", "london", "new york", "florida", "toronto", "miami", "europe", "india", "venezuela", "guyana", "barbados", "grenada", "jamaica"]);

/** Single words that describe a post and not a place. */
const JUNK_WORDS = new Set(["budget", "price", "prices", "month", "months", "week", "weeks", "year", "years", "day", "days", "night", "nights", "neighborhood", "neighbourhood", "neighborhoods", "neighbourhoods", "area", "areas", "location", "locations", "vicinity", "beach", "condition", "terms", "town", "city", "community", "sea"]);

/** Words that start a place phrase: "in", "at", "near" and so on. */
const PREP = new Set(["in", "at", "near", "around", "off", "for", "along", "within"]);
/** Words skipped between a trigger and the name: "in the lush Rincon Valley", "for a Harbour View". */
const FILLER = new Set(["a", "an", "the", "very", "lush", "quiet", "nice", "good", "lovely", "beautiful", "safe", "prime", "popular", "exclusive", "secure", "great", "gorgeous", "stunning", "peaceful", "upscale", "sought"]);
/** Words that end a place phrase (or never start one): "for rent", "3 week", "house", "budget". */
const STOP = new Set([
  "and", "or", "with", "for", "from", "to", "in", "at", "on", "of", "the", "is", "are", "was", "be", "it", "has", "have", "we", "our", "you", "your", "my", "i", "a", "an", "this", "that",
  "very", "good", "nice", "safe", "sale", "rent", "rentals", "rental", "let", "lease", "month", "monthly", "week", "weeks", "night", "nights", "day", "days", "floor", "floors",
  "bedroom", "bedrooms", "bed", "beds", "bath", "baths", "bathroom", "bathrooms", "pool", "budget", "price", "asking", "ready", "available", "call", "contact", "only", "just", "also",
  "ideally", "preferably", "close", "near", "around", "walking", "distance", "looking", "search", "seeking", "want", "wanted", "need", "needs", "client", "clients", "buyer", "buyers",
  "brand", "new", "apartment", "apartments", "house", "houses", "townhouse", "townhouses", "villa", "villas", "condo", "condos", "unit", "units", "land", "lot", "lots", "office", "offices",
  "studio", "studios", "room", "rooms", "listing", "listings", "property", "properties", "ladies", "guests", "family", "friends", "people", "anyone", "someone", "please", "thanks", "thank",
  "hello", "hi", "great", "lovely", "beautiful", "fully", "furnished", "unfurnished", "semi", "detached", "modern", "luxury", "spacious", "ttd", "usd", "tt", "us", "whatever", "going",
  "any", "some", "all", "each", "every", "dear", "hey", "guys", "urgent", "urgently", "more", "most", "other", "another", "both", "no", "not", "only", "one", "two", "three",
]);

const ALPHA = /^\p{L}[\p{L}'’.-]*$/u;
const BOUNDARY = /[|,;:()*!?\n\r•·/–—]|\s-\s/u;

/** A snippet is compared and stored as its place key: case, accents, apostrophes and punctuation ignored. */
const keyOf = (s: string) => placeKey(s);

/** The compass and room checks test single words; a phrase is junk when any word is a room or a class. */
export function isJunkPlaceName(name: string): boolean {
  const key = keyOf(name);
  if (!key || /\d/.test(key) || key.length < 3) return true;
  if (SKIP_HINTS.has(key) || NOT_PLACES.has(key)) return true;
  const words = key.split(" ");
  if (words.length > 4) return true;
  if (words.some((w) => ROOM_WORDS.has(w) || CLASS_WORDS.has(w))) return true;
  if (words.every((w) => COMPASS_WORDS.has(w))) return true;
  if (words.length === 1 && (COMPASS_WORDS.has(key) || JUNK_WORDS.has(key))) return true;
  if (ADDRESS_START.has(words[0]!)) return true;
  if (words.length >= 2 && ADDRESS_END.has(words[words.length - 1]!)) return true;
  return false;
}

const isCap = (w: string) => /^\p{Lu}/u.test(w);

/** A word as a place name reads: "HARBOUR" and "circle" are "Harbour" and "Circle"; a word with mixed case is kept as written. */
const titleWord = (w: string) => (w === w.toUpperCase() || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w);

/**
 * Place-like snippets in a post, in the order they appear, each as written in the post (no duplicates by key). Junk is removed.
 * A snippet follows a PREP word, or opens a clause with a capital ("Harbour View apartment for rent"). Fillers ("the lush") are skipped.
 */
export function placeSnippets(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const segment of text.split(BOUNDARY)) {
    const words = segment.trim().split(/\s+/).map((w) => w.replace(/[!?;:,]+$/g, "").replace(/^[("'“”]+/, "")).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const lw = w.toLowerCase();
      const prep = PREP.has(lw);
      const start = i === 0 && isCap(w) && !STOP.has(lw) && !FILLER.has(lw);
      if (!prep && !start) continue;
      let j = prep ? i + 1 : i;
      while (j < words.length && FILLER.has(words[j]!.toLowerCase())) j++;
      const taken: string[] = [];
      while (j < words.length && taken.length < 4) {
        const x = words[j]!;
        if (!ALPHA.test(x) || STOP.has(x.toLowerCase())) break;
        if (start && !prep && !isCap(x)) break;
        taken.push(x.replace(/\.$/, ""));
        j++;
      }
      if (!taken.length) continue;
      const snippet = taken.map(titleWord).join(" ");
      const key = keyOf(snippet);
      if (seen.has(key) || isJunkPlaceName(snippet)) continue;
      seen.add(key);
      out.push(snippet);
    }
  }
  return out;
}

/** The one snippet a question asks about: the first with two or more words (a name, not a word), else the first. */
export function primarySnippet(snippets: readonly string[]): string | null {
  return snippets.find((s) => s.includes(" ")) ?? snippets[0] ?? null;
}

/** One known place a snippet can be matched to. `area` is the matcher's area (a development's parent, or the place itself). */
export type PlaceCandidate = { key: string; canonical: string; area: string | null; development: string | null };

/** A place's canonical name and matcher area, as the guess and the taught answer store them. */
export type PlaceGuess = { canonical: string; area: string | null; development: string | null };

/**
 * Every name the desk already knows a place by: the gazetteer (areas, developments and their aliases), the taught places and aliases,
 * and the knowledge terms. Pure: the caller passes the terms and the taught areas read from the store.
 */
export function placeCandidates(terms: readonly KnownTerm[], taught: TaughtAreas | null): PlaceCandidate[] {
  const out = new Map<string, PlaceCandidate>();
  const add = (name: string, canonical: string, area: string | null, development: string | null) => {
    const key = keyOf(name);
    if (key && !out.has(key)) out.set(key, { key, canonical, area, development });
  };
  for (const a of AREAS) add(a, a, a, null);
  for (const d of DEVELOPMENTS) {
    for (const alias of [d.name, ...d.aliases]) add(alias, d.name, d.parent, d.name);
  }
  for (const p of taught?.places ?? []) add(p.name, p.name, p.name, null);
  for (const a of taught?.aliases ?? []) {
    const dev = developmentOf(a.canonical);
    add(a.alias, dev?.name ?? a.canonical, dev ? dev.parent : a.canonical, dev?.name ?? null);
  }
  for (const t of terms) {
    const canonical = t.area ?? t.development;
    if (!canonical) continue;
    const dev = t.development ? developmentOf(t.development) : null;
    add(t.term, canonical, t.area ?? dev?.parent ?? null, t.development ?? null);
  }
  return [...out.values()];
}

/** Levenshtein distance, with an early stop once it passes `limit`. */
export function editDistance(a: string, b: string, limit = Infinity): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * The known place a snippet is a close spelling of, or null. Only a close match counts: at most one edit for a short name, two for a
 * long one. An exact key is not a guess (the parser reads it already), and a short snippet never guesses.
 */
export function closestPlace(snippet: string, candidates: readonly PlaceCandidate[]): PlaceGuess | null {
  const key = keyOf(snippet);
  if (key.length < 5) return null;
  const limit = key.length >= 10 ? 2 : 1;
  let best: { c: PlaceCandidate; d: number } | null = null;
  for (const c of candidates) {
    if (c.key === key) return null;
    const d = editDistance(key, c.key, limit);
    if (d <= limit && (!best || d < best.d)) best = { c, d };
  }
  return best ? { canonical: best.c.canonical, area: best.c.area, development: best.c.development } : null;
}

/** The place the desk means by a guess, as a sentence's place: its matcher area (a development's parent, or the place itself). */
export function guessedInPlace(g: PlaceGuess): string {
  return g.area ?? g.canonical;
}

/** A budget with its decimal figure and no currency word: "Budget 2.7" (TT$2.7 million, if the teacher agrees). */
const BARE_BUDGET = /\bbudget\s*:?\s*(\d{1,2}\.\d{1,2})\b/i;
export function bareBudgetOf(text: string): { snippet: string; figure: number; currency: "TTD" | "USD" } | null {
  const m = BARE_BUDGET.exec(text);
  if (!m) return null;
  const figure = Number(m[1]);
  if (!Number.isFinite(figure) || figure <= 0) return null;
  const currency = /\bUS\$|\bUSD\b/i.test(text) ? "USD" : "TTD";
  return { snippet: m[0], figure, currency };
}

/** A short-let wording: "3 week rental", "a week's let", "short let", "holiday rental". */
const SHORT_LET = /\b(?:(?:\d+|one|two|three|four|five|six)[\s-]+)?(?:week|weeks|night|nights|wk|wks)[\s-]+(?:rental|rent|let|stay|lease|booking)s?\b|\bshort[\s-]?(?:let|term)s?\b|\bholiday\s+(?:let|rental)s?\b/i;
export function shortLetWordingOf(text: string): string | null {
  const m = SHORT_LET.exec(text);
  return m ? m[0].trim() : null;
}

/** Property words the parser does not read as a type yet. A teacher says whether one is a type to learn. */
const TYPE_WORDS = ["duplex", "loft", "studio", "bungalow", "cottage", "chalet", "warehouse", "shop", "flat", "bedsitter"];
export function unreadTypeWordOf(text: string): string | null {
  const lower = text.toLowerCase();
  for (const w of TYPE_WORDS) {
    if (new RegExp(`\\b${w}s?\\b`).test(lower)) return w;
  }
  return null;
}
