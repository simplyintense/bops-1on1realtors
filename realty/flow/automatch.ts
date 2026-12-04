import type { AreaKnowledgeIndex } from "./area-knowledge.ts";
import { areaKey, parseRegion, type AreaMatch, type AreaResolver } from "./areas.ts";
import { areasForMatch, isCentralAreaGroup, kindsNamed, type KindName } from "../extract.ts";
import { type AskFacts } from "./ask-match.ts";
import { isUsd, moneyWithTtd, shortMoney, ttdValue } from "./fx.ts";
import { moneyLabel } from "./market-search.ts";
import { categoryOfListing, categoryOfRequest, fitsOurListing, listingTtd, ourAreaContext, ourAreaRelation, PRICE_BAND, type LiveRequest } from "./live-match.ts";
import { nearbyDriveLabel } from "./taught-areas.ts";
import { namedInListing, placeAreaRelation, type PlaceDirectory } from "./places.ts";
import { sameDemandIdentity, demandIdentityOf, sameSender, withinFoldWindow } from "./demand-identity.ts";
import { FURNISHING_MISMATCH_SCORE_CAP, furnishedAskMissesListing, furnishingMismatchPenalty, listingIsFurnishingFlexible } from "./furnishing.ts";
import { listingTypeWord } from "./listing-title.ts";
import type { Listing } from "./source.ts";
import type { FeatureCode } from "./search-filters.ts";
import { askedSizeLabel, sizeLabel, type Size } from "./size.ts";
import { applySizeUnknownPenalty, listingFloorSqft, type FlexConfirm, type SizeHold } from "./size-gate.ts";

/**
 * 1on1 CRM Automatch: WhatsApp demand (people looking, from the search store) against our active CRM listings, each pair
 * scored 0–100. Read only: nothing here sends, writes or calls anything.
 *
 * Eligibility is the live matching rules, not a copy of them: fitsOurListing and the area tiers from live-match.ts. So every
 * pair here is one matchOurListings would also give. Money is compared in TTD at the fixed rate (fx.ts). The score is this file's:
 *   price 25    the listing at or under the budget is full (a range: anywhere from its floor to its ceiling); linear down to 0 at 30%
 *               past the edge (PRICE_BAND); a missing price or budget is 0, and a floor with no ceiling is an unknown budget (0)
 *   area 30     same area 30, a region asked for by name ("North West") 20, nearby 15. With DESK_CONTROLLED_PLACES on and a tagged
 *               listing (places.ts): exact place tag 30, the asked place as a parent tag (Maraval ask, Moka listing) nearby 15, the
 *               asked place inside the listing's place (Moka ask, Maraval-only listing) nearby 15, an umbrella ask in its region 20
 *               (and a region-only ask is capped below strong, REGION_ONLY_SCORE_CAP)
 *   beds 20     in the asked beds (a range: any in it) 20, one more than the most asked 10, else 0 (fewer than asked is out); missing 0
 *   type 10     sale/rent agrees (5; eligibility makes it agree) + kind of place agrees (5; no type asked is 5)
 *   recency 15  the ask's posted date (first seen, else last seen), by whole days old: 15 to 30 days, 12 to 60, 9 to 90, 6 to 120, 3 to 365, 0 after
 *   lot 25      only when the ask states a lot size AND the listing has one (CRM lot_size_value + lot_size_unit, else a lot_size text that
 *               reads as a size). A lot at or above the asked size (a single figure is a minimum) is full; below it, linear down to 0 at
 *               20% short (LOT_BAND: the lot's own 20%, not the price band's 30%). A range asked is full inside it and falls away 20% past either end. If either
 *               side has no lot size the part is absent: no points and no penalty, and the pair is scored exactly as before. Floor
 *               area is read and stored but not scored.
 * The parts add up to at most 100 and the score is their rounded sum. With the lot part present the sum is out of 125, so it is
 * scaled by 100/125 (totalScore): a pair is measured against what could be checked, and STRONG and FAIR keep their meaning. A furnished/FFE rental ask is never paired with a semi-furnished or unfurnished listing (furnishedAskMissesListing:
 * a miss, so the pair is left out). On a rental, an unfurnished ask against a furnished/FFE listing
 * then takes off 15 (FURNISHING_MISMATCH_PENALTY), and the score is capped below strong
 * (FURNISHING_MISMATCH_SCORE_CAP, 74) so it cannot be emailed as a strong match. A listing marked furnishing-flexible
 * (willing to furnish or unfurnish) takes no penalty, no cap and no exclusion. FF and FFE score the same both ways. Semi-furnished asks,
 * flexible, unknown or null, same-state, and sales are unchanged. A typeless ask that names bedrooms is treated as
 * residential and will not match a commercial listing. The kind penalty (kindMismatchPenalty) takes off 30 (KIND_MISMATCH_PENALTY)
 * for a house-only ask against an apartment, a standalone ask against a townhouse or apartment, or an apartment-only ask against
 * a house. When the title names no kind, the CRM style does: house, or apartment-townhouse (which counts as an apartment for this, so only
 * the house-only and standalone asks are penalised). Anything else (both kinds named, "home" alone, a villa, an unknown listing type) takes no penalty.
 * Category (usage and style, categoryOfListing) is a hard exclude in live matching, so it is not scored here.
 * Features (featureFit) are a signed part, never an exclusion: a feature the ask names and the listing lists adds 3 (up to 6); one it
 * does not list takes 5 off (up to 10). Only when the listing has a features list. Office space counts for a residential ask only.
 * Bands: 75+ strong, 50–74 fair, below 50 not shown.
 *
 * Square footage (size-gate.ts) is a firm check, not a score part, and it runs before the feedback and the folding: when the request
 * names a floor area (or, failing that, a lot size), a listing more than 30% under the ask (below 70% of the least asked, SIZE_UNDER) is
 * dropped from every count and list. A listing within 30% under the ask (70% of the least asked or more) is a full size fit and is sent
 * automatically with no agent confirm: one a little under the ask (under 95%) is sent with the "a little under" note. There is no
 * hold-to-confirm band for size. A listing bigger than a maximum the client stated (up to X, no more than X, or the top of a range) is
 * dropped; with no budget given, a listing more than 3 times the size asked is dropped too. Otherwise a bigger listing is not dropped for
 * its size (the budget check still applies). A listing
 * with no floor area or lot size listed, or only its land area, or an unclear one (a range, or a dotted figure like "10.000"), is not
 * held: it is still matched, its note starts "Size unconfirmed", and it takes a penalty. A residential pair loses SIZE_UNKNOWN_PENALTY,
 * but never drops below FAIR because of it (a strong match can fall to FAIR). A land or commercial pair (landOrCommercialPair) loses
 * SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL, also floored at FAIR (SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL), so it is never dropped from the list because of a missing size. The penalty is kept on `penalty.sizeUnknown` so the
 * feedback can't put it back, and the pair is noted on the row (`sizeUnknown`). A commercial ask for a warehouse or an office is also checked against the kind of space listed (space-use.ts): the
 * other kind is dropped, and a listing that shows no kind is held for the agent to check; a use hold takes no size penalty.
 * A held pair is never emailed to an agent. A request with no size is scored exactly as before. A text naming several different figures
 * for one kind stores no size for that kind (flow/size.ts): on a request it is "no size asked"; on a listing it is "no size listed", so
 * the pair is scored lower as unknown.
 *
 * Reposts that hit the same listing are one row (foldSameSenderPairs): the same request from one sender (near-identical
 * text, or the same sender with the same sale or rent, beds, budget within 15% and posted within 14 days). The row is the
 * marked copy if there is one, else the best score (tie: the newer ask), and the posts add up.
 *
 * Portable: no node:*, no next, no bare process.
 */

export const STRONG = 75;
export const FAIR = 50;

export const WEIGHT = { price: 25, area: 30, beds: 20, saleRent: 5, kind: 5 } as const;
/** The lot-size part's weight: the same as price. Scored only when both the ask and the listing give a lot size. */
export const LOT_WEIGHT = WEIGHT.price;
/**
 * A lot short of the ask (or past a range's top) loses points linearly to 0 at this share off: 20%. A literal, not PRICE_BAND (which is
 * 30%), so the lot score is unchanged by the price band's width.
 */
export const LOT_BAND = 0.2;
/** The other parts' most points (price, area, beds, sale/rent, kind and recency's 15). With a lot part the sum is out of this plus LOT_WEIGHT. */
export const BASE_POINTS = 100;
/** A kind mismatch (kindMismatchPenalty) loses this many points. There is no cap on the score for it. */
export const KIND_MISMATCH_PENALTY = 30;
/** Two asks fold as reposts when their budgets are within this share of the larger (TT$ at fx.ts's rate). */
export const REPOST_BUDGET_TOLERANCE = 0.15;
/** A region-level ask's area points when the listing is in the region (a named place gets WEIGHT.area). */
export const AREA_IN_REGION = 20;
/** A region-only ask (its area is an umbrella, not a place) can't reach a strong match: its score is capped here. Kept in penalty.cap. */
export const REGION_ONLY_SCORE_CAP = STRONG - 1;
const DAY_MS = 86_400_000;
/** Recency by the ask's age in whole days: [the most days in the tier, its points]. Over the last tier is 0. */
export const RECENCY_TIERS: readonly (readonly [number, number])[] = [
  [30, 15],
  [60, 12],
  [90, 9],
  [120, 6],
  [365, 3],
];

function recencyPoints(days: number): number {
  const whole = Math.floor(days);
  return RECENCY_TIERS.find(([most]) => whole <= most)?.[1] ?? 0;
}

/**
 * A demand record as the scorer reads it: one ask, and when it was last seen (ISO). `postedAt` is when the ask was first seen
 * (ISO), when the record has it: recency is measured from that, else from lastSeenAt. `sender` is the poster's number (used only to
 * fold one sender's near-identical asks) and `posts` how many posts the record folds (the store's count), both optional.
 */
export type AutomatchAsk = {
  id: string;
  area: string;
  /** The least beds asked (the one figure, or the low end of a range). */
  beds: number | null;
  /** The most beds of a range ("2 or 3 bed" is 2 to 3). Absent or null for a single figure. */
  bedsMax?: number | null;
  /** The budget in `currency`: the single figure, or the ceiling of a range. null when the ask gives none. */
  budget: number | null;
  /** The floor of a budget range, when the ask gives one. With `budget` null it is a floor with no ceiling. */
  budgetMin?: number | null;
  currency: "TTD" | "USD";
  /** The asked kind of place (house, apartment, land…), or null. */
  type: string | null;
  listingType: "sale" | "rent";
  /** Raw furnishing wording (a CRM status, or the ask's notes / original text). Missing is unknown: no penalty. */
  furnishing?: string | null;
  lastSeenAt: string;
  postedAt?: string;
  sender?: string;
  posts?: number;
  /** The lot size asked, canonical sq ft (a single figure is a minimum; "up to" is a max alone). Absent: none asked, so no lot part. */
  lot?: Size;
  /** The WhatsApp message text, used to fold a cross-group repost when the sender is missing. */
  text?: string;
  /** The area is a pending place guess, not the post's own words: staff copy must not present it as a fact. */
  areaGuess?: boolean;
  /** The floor area asked, canonical sq ft (a single figure is a minimum; "up to" is a max alone), read like the lot. Absent: none asked. */
  floor?: Size;
};

export type AreaRelation = "same" | "nearby";
/** `lot` is present only when the ask and the listing both gave a lot size; absent means "not compared", not 0. */
export type ScoreParts = { price: number; area: number; beds: number; saleRent: number; kind: number; recency: number; lot?: number; features?: number };
/**
 * `penalty` is what was taken off after the parts and the cap that came with it, so reapplyPenalties can put them back after the agents'
 * feedback rescored a pair from its parts. `points` are the furnishing and kind points (scorePair) and, for a size the gate reads as too
 * far out with SIZE_OUT_PENALTY set, that many more. `sizeUnknown` is an unconfirmed size's penalty (applySizeGate): its points and its
 * floor (FAIR for a residential pair, and FAIR for land or commercial: SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL), applied after the parts and before the cap. The cap is furnishing,
 * or a region-only ask's REGION_ONLY_SCORE_CAP (a region-only pair can have points 0 here). Absent when there was none.
 */
export type Scored = { score: number; reason: string; parts: ScoreParts; penalty?: { points: number; cap: number | null; sizeUnknown?: { points: number; floor: number | null } } };
export type Band = "strong" | "fair";
/**
 * `sizeHold` is set when the square footage or kind-of-space gate (size-gate.ts) holds the pair for the agent to confirm before it is
 * sent. `sizeFlex` is set when the agent has confirmed the client can go smaller, so a flexible size hold was sent instead. `sizeUnknown`
 * is set when the listing's size can't be compared (no floor area, unclear): the pair is sent, scored lower by `points`, with its note.
 */
export type AutomatchPair = Scored & { ask: AutomatchAsk; listing: Listing; areaRelation: AreaRelation; sizeHold?: SizeHold; sizeFlex?: FlexConfirm; sizeUnknown?: { points: number; text: string } };
/**
 * One row after folding: the representative pair of one request's reposts on a listing (the marked copy, else the best), the posts
 * they add up to, and every folded ask's id (the representative's included), so a link to any of them still finds the row.
 */
export type AutomatchGroup = AutomatchPair & { posts: number; foldedAskIds: string[] };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The budget as a row shows it: TT$ as it is; a USD ask as "asked in US$ (US$650k ≈ TT$4.41m)". */
export function askBudgetLabel(budget: number, currency: string): string {
  return isUsd(currency) ? `asked in US$ (${moneyWithTtd(budget, "USD")})` : (moneyLabel(budget, "TTD") ?? String(budget));
}

/** The kinds an ask names: from its wording when it has text (kindsNamed), else its type. */
function askKinds(ask: Omit<AutomatchAsk, "id">): Set<KindName> {
  return kindsNamed(ask.text?.trim() ? ask.text : (ask.type ?? ""));
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");

/** The kind a CRM style gives a listing whose title names none: house, or apartment-townhouse (its word, and the kind it is checked as). */
const styleKind = (style: string | null | undefined): { word: string; kind: KindName } | null =>
  style === "house" ? { word: "house", kind: "house" } : style === "apartment-townhouse" ? { word: "apartment or townhouse", kind: "apartment" } : null;

/**
 * The kind penalty, 30 points, for three mismatches only: a house-only ask (house, bungalow, stand alone, detached or single family,
 * and no townhouse, apartment, condo, flat, unit or villa) against an apartment or condo; a standalone ask (stand alone, detached or
 * single family, with no townhouse or apartment) against a townhouse or apartment; an apartment-only ask (no townhouse, house or
 * villa) against a house or bungalow. A villa listing word, or a listing of unknown type, takes none. Pure.
 */
export function kindMismatchPenalty(ask: Omit<AutomatchAsk, "id">, l: Listing): { points: number; text: string | null } {
  const named = askKinds(ask);
  // When the title names no kind, the CRM's style does: house, or apartment-townhouse (either; the apartment kind stands for it, so
  // only the house-only and standalone asks are penalised against it).
  const titled = listingTypeWord(l.title, l.propertyKind);
  const fromStyle = titled ? null : styleKind(l.style);
  const listed = titled ?? fromStyle?.word ?? null;
  const listedKind: KindName | null = fromStyle
    ? fromStyle.kind
    : listed === "townhouse" ? "townhouse" : listed === "apartment" || listed === "condo" ? "apartment" : listed === "house" || listed === "bungalow" ? "house" : null;
  if (!listed || !listedKind) return { points: 0, text: null };
  const houseFamily = named.has("house") || named.has("standalone");
  const standaloneOnly = named.has("standalone") && !named.has("townhouse") && !named.has("apartment");
  const houseOnly = houseFamily && !named.has("townhouse") && !named.has("apartment") && !named.has("villa");
  const apartmentOnly = named.has("apartment") && !named.has("townhouse") && !houseFamily && !named.has("villa");
  const hit = (text: string) => ({ points: KIND_MISMATCH_PENALTY, text });
  if (standaloneOnly && (listedKind === "townhouse" || listedKind === "apartment")) return hit(`asked for a standalone house, listing is ${article(listed)} ${listed}`);
  if (houseOnly && listedKind === "apartment") return hit(`asked for a house only, listing is ${article(listed)} ${listed}`);
  if (apartmentOnly && listedKind === "house") return hit(`asked for an apartment, listing is ${article(listed)} ${listed}`);
  return { points: 0, text: null };
}

/** The features an ask names, by tight phrases in its text (not search-filters' FTS words). `residential` ones count only for a residential ask. */
const ASK_FEATURES: readonly { code: FeatureCode; label: string; re: RegExp; residential?: true }[] = [
  { code: "pool", label: "pool", re: /\bpool\b/i },
  { code: "gym", label: "gym", re: /\bgym\b/i },
  { code: "garden", label: "garden", re: /\b(?:garden|yard)\b/i },
  { code: "balcony", label: "balcony", re: /\bbalcon(?:y|ies)\b/i },
  { code: "gated_compound", label: "gated compound", re: /\bgated\b/i },
  { code: "pet_friendly", label: "pet friendly", re: /\bpet[\s-]?friendly\b|\bpets allowed\b|\bwith (?:a )?(?:dogs?|cats?|pets?)\b/i },
  { code: "parking_spaces", label: "parking", re: /\b(?:parking|garage|carport)\b/i },
  { code: "kitchen_apps", label: "kitchen appliances", re: /\bappliances\b/i },
  { code: "utilities_included", label: "utilities included", re: /\butilities\s+included\b/i },
  { code: "security", label: "security", re: /\bsecurity\b(?!\s+deposit)/i },
  { code: "office_space", label: "office space", re: /\b(?:office space|home office|study)\b/i, residential: true },
];
export const FEATURE_HIT_POINTS = 3;
export const FEATURE_HIT_MAX = 6;
export const FEATURE_MISS_POINTS = 5;
export const FEATURE_MISS_MAX = 10;

/**
 * The features part: each feature the ask names that the listing lists adds FEATURE_HIT_POINTS (at most FEATURE_HIT_MAX), and each one
 * it does not list takes FEATURE_MISS_POINTS off (at most FEATURE_MISS_MAX). Only when the listing has a features list and the ask names
 * one; otherwise null (no part). Never excludes. Pure.
 */
export function featureFit(ask: Omit<AutomatchAsk, "id">, askCategory: string | null, listed: readonly string[] | null | undefined): { points: number; text: string } | null {
  if (!listed?.length || !ask.text) return null;
  const residential = askCategory === "residential";
  const named = ASK_FEATURES.filter((f) => (!f.residential || residential) && f.re.test(ask.text ?? ""));
  if (!named.length) return null;
  const has = named.filter((f) => listed.includes(f.code));
  const lacks = named.filter((f) => !listed.includes(f.code));
  const points = Math.min(FEATURE_HIT_MAX, has.length * FEATURE_HIT_POINTS) - Math.min(FEATURE_MISS_MAX, lacks.length * FEATURE_MISS_POINTS);
  return { points, text: [...has.map((f) => `has ${f.label}`), ...lacks.map((f) => `no ${f.label} listed`)].join(", ") };
}

/**
 * One ask against one listing: the score (an integer 0–100), its parts, and the one-line reason. `areaRelation` is the
 * listing's area against the ask's (null when it isn't checked: no points for area then). `driveMinutes` is the taught drive
 * time to a nearby listing's area, when there is one. Pure.
 */
export function scorePair(ask: Omit<AutomatchAsk, "id">, l: Listing, o: { areaRelation: AreaRelation | null; now: Date; driveMinutes?: number | null; area?: { points: number; text: string; region?: boolean } }): Scored {
  const cur = ask.currency;
  const askCategory = categoryOfRequest(ask.type, ask.beds);

  // Both prices in TTD (fx.ts), so a USD ask and a TTD listing compare, and the other way round.
  const lp = listingTtd(l);
  const shownListing = isUsd(l.currency) ? moneyWithTtd(l.price, "USD", l.ttdEquiv) : shortMoney(l.price, "TTD");
  // A range has a floor (budgetMin) and a ceiling (budget); a single figure is the ceiling. A floor with no ceiling is an unknown budget.
  const floor = ask.budgetMin ?? null;
  const ceiling = ask.budget ?? null;
  const label = floor && ceiling ? `${shortMoney(floor, cur)}–${shortMoney(ceiling, cur).replace(/^(TT|US)\$/, "")}` : ceiling ? (isUsd(cur) ? moneyWithTtd(ceiling, "USD") : shortMoney(ceiling, "TTD")) : "";
  let price: { points: number; text: string };
  if (!ceiling) price = { points: 0, text: "no budget given" };
  else if (!lp) price = { points: 0, text: "no price listed" };
  else {
    const lowTtd = floor ? ttdValue(floor, cur) : null;
    const highTtd = ttdValue(ceiling, cur);
    if (lowTtd !== null && lp < lowTtd) {
      const under = (lowTtd - lp) / lowTtd;
      price = { points: WEIGHT.price * Math.max(0, 1 - under / PRICE_BAND), text: `${shownListing}, ${Math.round(under * 100)}% under the ${label} budget` };
    } else if (lp > highTtd) {
      const over = (lp - highTtd) / highTtd;
      price = { points: WEIGHT.price * Math.max(0, 1 - over / PRICE_BAND), text: `${shownListing}, ${Math.round(over * 100)}% over the ${label} budget` };
    } else price = { points: WEIGHT.price, text: `${shownListing} ${floor ? "fits" : "within"} ${label} budget` };
  }

  let area: { points: number; text: string };
  // A region asked for by name is less than a place: the listing is somewhere in it, not in the place the ask named.
  const areaLabel = ask.areaGuess ? null : ask.area;
  // The "In region" path: the ask is a region, and the pair's area is the region's (by name here, or by the tagged region path).
  const inRegion = o.area ? o.area.region === true : o.areaRelation === "same" && parseRegion(ask.area) != null;
  if (o.area) area = o.area;
  else if (inRegion) area = { points: AREA_IN_REGION, text: areaLabel ? `In region (${areaLabel})` : "In region" };
  else if (o.areaRelation === "same") area = { points: WEIGHT.area, text: areaLabel ? `Same area (${areaLabel})` : "Same area" };
  else if (o.areaRelation === "nearby") area = { points: WEIGHT.area / 2, text: nearbyDriveLabel(l.area || "a neighbour", o.driveMinutes ?? null) };
  else area = { points: 0, text: "area not checked" };

  let beds: { points: number; text: string };
  if (ask.beds == null || !l.beds) beds = { points: 0, text: "beds unknown" };
  else {
    const least = ask.beds;
    const most = ask.bedsMax ?? ask.beds;
    const asked = least === most ? `${least}` : `${least}–${most}`;
    if (l.beds >= least && l.beds <= most) {
      beds = { points: WEIGHT.beds, text: least === most ? `${plural(l.beds, "bed")} as asked` : `${plural(l.beds, "bed")} (asked ${asked} beds)` };
    } else {
      // Fewer than the least asked is out (0 points); one more than the most asked is half.
      const gap = l.beds < least ? least - l.beds : l.beds - most;
      beds = { points: l.beds === most + 1 ? WEIGHT.beds / 2 : 0, text: `${plural(l.beds, "bed")}, ${gap === 1 ? "one" : gap} ${l.beds < least ? "fewer" : "more"} than the ${asked} asked` };
    }
  }

  const saleRent = ask.listingType === l.listingType ? WEIGHT.saleRent : 0;
  const kind = !askCategory || categoryOfListing(l) === askCategory ? WEIGHT.kind : 0;

  const posted = ask.postedAt ? Date.parse(ask.postedAt) : Number.NaN;
  const seen = Number.isFinite(posted) ? posted : Date.parse(ask.lastSeenAt);
  let recency: { points: number; text: string };
  if (!Number.isFinite(seen)) recency = { points: 0, text: "posted date unknown" };
  else {
    const days = Math.max(0, (o.now.getTime() - seen) / DAY_MS);
    recency = { points: recencyPoints(days), text: days < 1 ? "posted today" : `posted ${plural(Math.floor(days), "day")} ago` };
  }

  const lot = lotFit(ask.lot, l.lotSqft);
  const feat = featureFit(ask, askCategory, l.features);
  const parts: ScoreParts = { price: price.points, area: area.points, beds: beds.points, saleRent, kind, recency: recency.points, ...(lot ? { lot: lot.points } : {}), ...(feat ? { features: feat.points } : {}) };
  const flexible = listingIsFurnishingFlexible(l);
  const rawFurnish = furnishingMismatchPenalty(ask.listingType, ask.furnishing, l.furnishing);
  const furnish = flexible && rawFurnish.points > 0 ? { points: 0, text: "furnishing flexible (no penalty)" } : rawFurnish;
  const kindPenalty = kindMismatchPenalty(ask, l);
  const bits = [area.text, beds.text, price.text, lot?.text, recency.text, furnish.text, kindPenalty.text, feat?.text];
  let score = Math.min(100, Math.max(0, totalScore(parts) - furnish.points - kindPenalty.points));
  if (furnish.points > 0 && score > FURNISHING_MISMATCH_SCORE_CAP) {
    score = FURNISHING_MISMATCH_SCORE_CAP;
    bits.push("furnishing mismatch cannot reach a strong match");
  }
  if (inRegion && score > REGION_ONLY_SCORE_CAP) {
    score = REGION_ONLY_SCORE_CAP;
    bits.push("region only, cannot reach a strong match");
  }
  const reason = bits.filter((s): s is string => s != null).join(", ");
  const penaltyPoints = furnish.points + kindPenalty.points;
  const caps = [furnish.points > 0 ? FURNISHING_MISMATCH_SCORE_CAP : null, inRegion ? REGION_ONLY_SCORE_CAP : null].filter((c): c is number => c != null);
  const cap = caps.length ? Math.min(...caps) : null;
  return {
    score,
    reason,
    parts,
    ...(penaltyPoints > 0 || cap != null ? { penalty: { points: penaltyPoints, cap } } : {}),
  };
}

/**
 * The penalties, applied again after the agents' feedback: a feedback rule that rescores a pair from its parts (agent-feedback.ts, a
 * nearby area marked wrong) would otherwise drop them, and a penalised pair could climb back. In order: the parts' total less the
 * furnishing and kind points; then an unconfirmed size's penalty (applySizeUnknownPenalty, with its floor, if any); then the cap. The
 * result is never above the pair's score now, so scores only go down; best first again. Pure.
 */
export function reapplyPenalties<T extends AutomatchPair>(pairs: readonly T[]): T[] {
  return sortPairs(
    pairs.map((p) => {
      if (!p.penalty) return p;
      let score = Math.max(0, totalScore(p.parts) - p.penalty.points);
      if (p.penalty.sizeUnknown) score = applySizeUnknownPenalty(score, p.penalty.sizeUnknown.points, p.penalty.sizeUnknown.floor);
      if (p.penalty.cap != null) score = Math.min(score, p.penalty.cap);
      score = Math.min(p.score, score);
      return score === p.score ? p : { ...p, score };
    }),
  );
}

/**
 * The lot part for a pair, or null when it is not compared (the ask states no lot size, or the listing has none). The listing's lot
 * against the ask: inside it is full LOT_WEIGHT; short of the least asked (or past the most), linear down to 0 at LOT_BAND off. Pure.
 */
export function lotFit(asked: Size | null | undefined, listingSqft: number | null | undefined): { points: number; text: string } | null {
  if (!asked || (asked.min == null && asked.max == null)) return null;
  if (listingSqft == null || !Number.isFinite(listingSqft) || listingSqft <= 0) return null;
  const have = sizeLabel(listingSqft);
  const want = askedSizeLabel(asked);
  if (asked.min != null && listingSqft < asked.min) {
    const short = (asked.min - listingSqft) / asked.min;
    return { points: LOT_WEIGHT * Math.max(0, 1 - short / LOT_BAND), text: `${have} lot, ${Math.round(short * 100)}% under the ${want} asked` };
  }
  if (asked.max != null && listingSqft > asked.max) {
    const over = (listingSqft - asked.max) / asked.max;
    return { points: LOT_WEIGHT * Math.max(0, 1 - over / LOT_BAND), text: `${have} lot, ${Math.round(over * 100)}% over the ${want} asked` };
  }
  return { points: LOT_WEIGHT, text: `${have} lot ${asked.min != null && asked.max == null ? "meets" : "fits"} the ${want} asked` };
}

/**
 * A row's score from its parts: their sum, rounded and kept to 0–100. With a lot part the sum is out of BASE_POINTS + LOT_WEIGHT, so it
 * is scaled back to 100; without one it is the plain sum, as it always was.
 */
export function totalScore(parts: ScoreParts): number {
  const { lot, ...rest } = parts;
  const base = Object.values(rest).reduce((a, b) => a + b, 0);
  const sum = lot == null ? base : ((base + lot) * BASE_POINTS) / (BASE_POINTS + LOT_WEIGHT);
  return Math.min(100, Math.max(0, Math.round(sum)));
}

/** The pairs' order: best score first, then the newer ask, then the listing's title. */
export function sortPairs<T extends AutomatchPair>(pairs: T[]): T[] {
  return pairs.sort((a, b) => b.score - a.score || Date.parse(b.ask.lastSeenAt) - Date.parse(a.ask.lastSeenAt) || a.listing.title.localeCompare(b.listing.title));
}

/** The band a score falls in, or null below FAIR (never shown). */
export function bandOf(score: number): Band | null {
  return score >= STRONG ? "strong" : score >= FAIR ? "fair" : null;
}

/** How many pairs fall in each band. */
export function bandCounts(pairs: readonly { score: number }[]): { strong: number; fair: number } {
  return { strong: pairs.filter((p) => bandOf(p.score) === "strong").length, fair: pairs.filter((p) => bandOf(p.score) === "fair").length };
}

/** The live matching request for one ask (the same shape matchOurListings takes). */
export function requestOf(a: AutomatchAsk): LiveRequest {
  return { intent: a.listingType === "rent" ? "rent" : "buy", area: a.area, beds: a.beds, bedsMax: a.bedsMax ?? null, propertyType: a.type, priceMin: a.budgetMin ?? null, priceMax: a.budget, currency: a.currency, monthly: false };
}

/** An ask as the duplicate rule reads it (sameDemandAsk, ask-match.ts). */
export function askFactsOf(a: AutomatchAsk): AskFacts {
  return { area: a.area, development: null, beds: a.beds, bedsMax: a.bedsMax ?? null, price: a.budget, currency: a.currency, type: a.type, listingType: a.listingType };
}

/**
 * Every eligible pair, best first (score, then the newer ask, then the listing title). Eligibility and the area tiers are
 * live-match.ts's, so an ask never pairs with a listing of the other kind (sale vs rent), and the same listings come back
 * as matchOurListings would give. An ask with no area is never matched. One pair per ask and listing: a listing that is
 * repeated in the CRM's list is counted once. Area lookups are once per distinct area.
 */
export async function automatchPairs(
  asks: readonly AutomatchAsk[],
  listings: readonly Listing[],
  areas: AreaResolver,
  now: Date,
  knowledge: AreaKnowledgeIndex | null = null,
  places: PlaceDirectory | null = null,
): Promise<AutomatchPair[]> {
  const out: AutomatchPair[] = [];
  const onceById = [...new Map(listings.map((l) => [l.id, l] as const)).values()];
  const seenAsk = new Set<string>();
  const work: { ask: AutomatchAsk; area: string; fits: Listing[] }[] = [];
  for (const ask of asks) {
    if (!ask.area || seenAsk.has(ask.id)) continue;
    seenAsk.add(ask.id);
    const r = requestOf(ask);
    // A furnished (FF/FFE) rental ask is never paired with a semi-furnished or unfurnished listing (furnishing.ts): a miss, not a penalty.
    const fits = onceById.filter((l) => fitsOurListing(r, l) && !furnishedAskMissesListing(ask.listingType, ask.furnishing, l));
    if (fits.length) work.push({ ask, area: ask.area, fits });
  }
  // The names ourAreaContext will resolve, looked up first a few at a time: a cold resolver was one network call after another.
  const shared = onceEach(areas);
  await resolveAll(shared, work.flatMap(({ area, fits }) => {
    const plan = areasForMatch(area);
    return [...plan.same, ...plan.nearby, ...fits.flatMap((l) => [l.area, l.legacyArea ?? ""]).filter(Boolean)];
  }));
  for (const { ask, area, fits } of work) {
    // A tagged listing's old area text is checked too, so taught pairs and directory answers on the old names keep working.
    const legacy = places ? fits.flatMap((l) => (l.legacyArea ? [{ ...l, area: l.legacyArea }] : [])) : [];
    const ctx = await ourAreaContext(area, legacy.length ? [...fits, ...legacy] : fits, shared, knowledge);
    for (const l of fits) {
      const byTag = places ? placeAreaRelation(places, area, l) : null;
      // DESK_CONTROLLED_PLACES: the list's own structure (same place, parent/child, umbrella, island) decides; two unrelated places
      // ("outside") go to the old rules, where taught pairs (drive times, apart) and the directory decide as before. The old rules
      // also read a tagged listing's old area text (legacyArea), so names taught against it still count.
      const relNow = ourAreaRelation(ctx, l);
      const relOld = l.legacyArea && places ? ourAreaRelation(ctx, { ...l, area: l.legacyArea }) : null;
      const rel = relNow?.tier === "same-area" || !relOld ? relNow : relOld?.tier === "same-area" || !relNow ? relOld : relNow;
      // Inside (Moka ask, Maraval-only listing) is nearby; when the old rules already call it a neighbour, their reason (drive time) is kept.
      // The listing's own title or address naming the asked place beats a broader tag (Moka ask, a listing tagged only Maraval): same area, 30.
      // Only for "inside": a parent-tag pair (Port of Spain ask, Maraval listing) is a descendant expansion, so the text can't lift it to 30.
      const named = byTag?.kind === "inside" ? namedInListing(places!, area, l) : null;
      const keepOld = byTag?.kind === "inside" && rel?.tier === "neighbour" && !named;
      if (byTag && byTag.kind !== "outside" && !keepOld) {
        if (byTag.kind === "never") continue;
        const label = ask.areaGuess ? null : ask.area;
        // A place reached only through the list's structure (its child or its parent tag) is nearby, never the same area.
        const tagged = named ? { areaRelation: "same" as const, area: { points: WEIGHT.area, text: `Same area (${label ? `${label}, ` : ""}named in the listing's ${named.where})` } }
          : byTag.kind === "exact" ? { areaRelation: "same" as const, area: { points: WEIGHT.area, text: label ? `Same area (${label})` : "Same area" } }
          : byTag.kind === "parent-tag" ? { areaRelation: "nearby" as const, area: { points: WEIGHT.area / 2, text: `Nearby: ${l.area || byTag.via.name} is in ${byTag.place.name}` } }
          : byTag.kind === "inside" ? { areaRelation: "nearby" as const, area: { points: WEIGHT.area / 2, text: `Nearby: ${byTag.place.name} is in ${byTag.via.name}` } }
          : { areaRelation: "same" as const, area: { points: AREA_IN_REGION, text: `In region (${byTag.region})`, region: true } };
        out.push({ ...scorePair(ask, l, { areaRelation: tagged.areaRelation, now, area: tagged.area }), ask, listing: l, areaRelation: tagged.areaRelation });
        continue;
      }
      // Untagged, unknown ask, or two unrelated places on the list ("outside"): the old rules decide, exactly as with the flag off.
      if (!rel) continue;
      const areaRelation: AreaRelation = rel.tier === "same-area" ? "same" : "nearby";
      const driveMinutes = rel.via === "taught" ? (rel.relMin ?? null) : null;
      out.push({ ...scorePair(ask, l, { areaRelation, now, driveMinutes }), ask, listing: l, areaRelation });
    }
  }
  return sortPairs(out);
}

/** Area lookups at once while warming a run's names (resolveAll). The market's resolve_area is a stateless call per name. */
export const AREA_LOOKUPS_AT_ONCE = 6;

/** The resolver for one run: each name's resolve is asked once and shared (a failure stays a failure for the run). lookup passes through. */
function onceEach(areas: AreaResolver): AreaResolver {
  const resolved = new Map<string, Promise<AreaMatch | null>>();
  return {
    lookup: (text) => areas.lookup(text),
    resolve: (text) => {
      let p = resolved.get(text);
      if (!p) {
        p = areas.resolve(text);
        resolved.set(text, p);
      }
      return p;
    },
  };
}

/** Resolves each distinct name, at most AREA_LOOKUPS_AT_ONCE at a time. Never throws: a failed name fails again where it's used (refFor reads that as unmapped). */
async function resolveAll(areas: AreaResolver, names: readonly string[]): Promise<void> {
  const queue = [...new Set(names)];
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) await areas.resolve(name).catch(() => null);
  };
  await Promise.all(Array.from({ length: Math.min(AREA_LOOKUPS_AT_ONCE, queue.length) }, worker));
}

function identityOfAsk(a: AutomatchAsk) {
  return demandIdentityOf(askFactsOf(a), { sender: a.sender, text: a.text, at: a.postedAt ?? a.lastSeenAt });
}

/** Two asks' beds overlap: a missing count on either side passes, else the two ranges ([beds, bedsMax ?? beds]) share a number. */
function bedsOverlap(a: AutomatchAsk, b: AutomatchAsk): boolean {
  if (a.beds == null || b.beds == null) return true;
  return a.beds <= (b.bedsMax ?? b.beds) && b.beds <= (a.bedsMax ?? a.beds);
}

/** Two asks' budgets are within REPOST_BUDGET_TOLERANCE of each other in TT$ (the larger is the base); a missing budget passes. */
function budgetsWithin(a: AutomatchAsk, b: AutomatchAsk): boolean {
  if (a.budget == null || b.budget == null) return true;
  const x = ttdValue(a.budget, a.currency);
  const y = ttdValue(b.budget, b.currency);
  return Math.abs(x - y) <= REPOST_BUDGET_TOLERANCE * Math.max(x, y);
}

/**
 * The second way two pairs on one listing are one request reposted (foldSameSenderPairs): the same sender (phone), the same sale
 * or rent, beds that overlap, a budget within 15%, each pair's area the same or nearby, and the asks posted within ASK_FOLD_DAYS.
 * Different senders never fold this way, and neither does a pair with no sender.
 */
export function isRepostOf(a: AutomatchPair, b: AutomatchPair): boolean {
  const x = a.ask;
  const y = b.ask;
  if (!sameSender(x.sender, y.sender) || x.listingType !== y.listingType) return false;
  if (!["same", "nearby"].includes(a.areaRelation) || !["same", "nearby"].includes(b.areaRelation)) return false;
  return bedsOverlap(x, y) && budgetsWithin(x, y) && withinFoldWindow(x.postedAt ?? x.lastSeenAt, y.postedAt ?? y.lastSeenAt);
}

/** Whether a pair's own ask has an outcome (a mark) on its listing: the caller's store, passed in so this stays pure. */
export type HasMark = (askId: string, listing: Listing) => boolean;

/**
 * Folds the reposts that hit the same listing into one row: the same sender's near-identical asks (or near-identical text when the sender
 * is missing: sameDemandIdentity, the window not applied), or the same request from one sender within the window (isRepostOf). Input is best
 * first (automatchPairs order), so the first pair of a group is the best score and, on a tie, the newer ask. The row is the group's first
 * marked pair (hasMark) when there is one, else that best pair; its posts are the sum of the group's posts, and foldedAskIds lists every ask.
 */
export function foldSameSenderPairs(pairs: readonly AutomatchPair[], hasMark?: HasMark): AutomatchGroup[] {
  const groups: AutomatchPair[][] = [];
  for (const p of pairs) {
    const ident = identityOfAsk(p.ask);
    const hit = groups.find(([seed]) => seed.listing.id === p.listing.id && (sameDemandIdentity(identityOfAsk(seed.ask), ident, undefined, { window: false }) || isRepostOf(seed, p)));
    if (hit) hit.push(p);
    else groups.push([p]);
  }
  return groups.map((members) => {
    const rep = (hasMark && members.find((m) => hasMark(m.ask.id, m.listing))) || members[0];
    return { ...rep, posts: members.reduce((n, m) => n + (m.ask.posts ?? 1), 0), foldedAskIds: [...new Set(members.map((m) => m.ask.id))] };
  });
}

/** Pairs in each band before and after folding the reposts (the CLI prints both). */
export function dedupeCounts(pairs: readonly AutomatchPair[], hasMark?: HasMark): { strong: { before: number; after: number }; fair: { before: number; after: number } } {
  const before = bandCounts(pairs);
  const after = bandCounts(foldSameSenderPairs(pairs, hasMark));
  return { strong: { before: before.strong, after: after.strong }, fair: { before: before.fair, after: after.fair } };
}

/** A stored demand record as the matcher reads it (SearchRow has all of these). */
export type DemandRow = {
  id: string;
  area: string | null;
  development: string | null;
  beds: number | null;
  price: number | null;
  currency: string | null;
  type: string | null;
  listingType: string | null;
  /** Explicit furnishing, when the record has it. */
  furnishing?: string | null;
  notes?: string | null;
  originalText?: string | null;
  lastSentAt: string;
  /** When the ask was first seen (ISO): the posted date recency is measured from. */
  firstSentAt?: string | null;
  /** The most beds of a range the ask gave (beds is the least). */
  bedsMax?: number | null;
  /** The lot size the ask states, canonical sq ft (flow/size.ts): a single figure is the min, "up to" the max alone. */
  lotSqftMin?: number | null;
  lotSqftMax?: number | null;
  /** The floor area the ask states, canonical sq ft: read like the lot (a single figure is the min, "up to" the max alone). */
  floorSqftMin?: number | null;
  floorSqftMax?: number | null;
  status?: string | null;
  senderPhone?: string | null;
  timesSeen?: number | null;
  /** A pending place guess, used only when area and development are empty. */
  matchArea?: string | null;
};

/** Parked and ignored asks are left out of Automatch (the owner set them aside). */
export function excludedDemand(d: { status?: string | null }): boolean {
  return d.status === "ignored" || d.status === "parked";
}

/** Wording that asks for a place: "looking for", "need a", "wanted", "my client", "sale search", "any … for sale?". Any of it makes a message a request. */
const ASKING_WORDS = new RegExp(
  [
    String.raw`\blooking\s+(?:for|to)\b`,
    String.raw`\bseeking\b`,
    String.raw`\bsearching\b`,
    String.raw`\bin\s+search\s+of\b`,
    String.raw`\bwanted\b`,
    String.raw`\bwants?\s+to\b`,
    String.raw`\b(?:rental|sale|property|purchase)\s+search\b`,
    String.raw`\bmy\s+client\b`,
    String.raw`\bclient\s+is\s+looking\b`,
    String.raw`\biso\b`,
    String.raw`\bin\s+need\s+of\b`,
    String.raw`\bneed(?:s|ed)?\s+(?:a|an|the|to|some|any|\d|one|two|three|four|five|six|house|home|apartment|townhouse|condo|flat|land|place|property|something|somewhere)\b`,
    String.raw`\bi\s+(?:need|want)\b`,
    String.raw`\brequir(?:e|es|ed|ements?)\b`,
    String.raw`\banyone\s+(?:has|have)\b`,
    String.raw`\bany\b[^\n]{0,80}?\bfor\s+(?:sale|rent)\b`,
  ].join("|"),
  "i",
);

/** Wording an advert uses: "for sale", "reduced", "price:", "luxury residences", "freehold", "ono", a bed-and-bath feature list (🛏 🚿). */
const ADVERT_WORDS = new RegExp(
  [
    String.raw`\bfor\s+(?:sale|rent)\b`,
    String.raw`\breduced\b`,
    String.raw`\bprice\s*:`,
    String.raw`\basking\s+price\b`,
    String.raw`\bluxury\b`,
    String.raw`\bresidences?\b`,
    String.raw`\bexclusive\b`,
    String.raw`\bopportunit(?:y|ies)\b`,
    String.raw`\bhome\s+away\s+from\s+home\b`,
    String.raw`\bcommercial\s+(?:rental|lease)\b`,
    String.raw`\bjust\s+listed\b`,
    String.raw`\bnew\s+listing\b`,
    String.raw`\b(?:available\s+now|now\s+available|units?\s+available)\b`,
    String.raw`\bwe\s+have\b[^.\n!?]{0,60}?\bavailable\b`,
    String.raw`\bsq\.?\s*f(?:t|eet)\b`,
    String.raw`\b(?:freehold|leasehold)\b`,
    String.raw`\bo\.?n\.?o\b`,
    String.raw`\bnegotiable\b`,
    String.raw`\bviewings?\s+(?:by|on)\s+appointment\b`,
    String.raw`\bexperience\b[^.\n]{0,60}\bliving\b`,
    "[\\u{1F6CF}\\u{1F6BF}]",
  ].join("|"),
  "iu",
);

/** An advert's pitch ("an excellent opportunity for an investor looking to acquire …", "an opportunity for companies seeking …"): its "looking to" is not a request. */
const ADVERT_PITCH = /\b(?:opportunity|ideal|perfect|great|suit(?:s|ed)?)\b[^.\n]{0,80}?\b(?:investors?|buyers?|families|owners?|companies|businesses|entrepreneurs|executives|teams)\b[^.\n]*/gi;

/** A question an advert asks its reader ("Looking for a new home?", "Are you renovating…?"): a pitch, not asking wording. Not a message's first sentence, which is the request itself. */
const RHETORICAL_QUESTION = /(?<=[\n.!]\s*)(?:looking\s+for|are\s+you|do\s+you)\b[^.!?\n]*\?/gi;

/** Asking wording is looked for in this many leading characters (a request says what it wants up front). */
const ASKING_WINDOW = 250;

/** A short message ending in a question mark is a question (a request), not an advert. */
const SHORT_QUESTION = 300;

/**
 * True when a WhatsApp message reads as a listing advert rather than a request. Pure. Used to leave adverts out of Automatch (askOf).
 * The headline (the first non-empty line) decides when it has advert wording and no asking wording. Otherwise the advert wording
 * must be there and no asking wording near the start, once the pitch and the rhetorical questions are read out, and it is not a
 * short question.
 */
export function looksLikeAdvert(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t || (t.endsWith("?") && t.length <= SHORT_QUESTION)) return false;
  const headline = t.split("\n").find((line) => line.trim())?.trim() ?? "";
  if (ADVERT_WORDS.test(headline) && !ASKING_WORDS.test(headline)) return true;
  // Asking wording counts near the start only: adverts often say "ideal for buyers seeking …" further down.
  const body = t.replace(ADVERT_PITCH, " ").replace(RHETORICAL_QUESTION, " ");
  return !ASKING_WORDS.test(body.slice(0, ASKING_WINDOW)) && ADVERT_WORDS.test(body);
}

/** Title and address words that name no place: the type, the deal and the filler. A name is a word of four letters or more not in here. */
const NAME_STOP = new Set(["office", "studio", "space", "apartment", "house", "townhouse", "condo", "land", "unit", "rent", "sale", "road", "street", "avenue", "lane", "drive", "close", "trace", "gardens", "village", "lands", "towers", "with", "from", "that", "this"]);

/** The title and address words that name the listing's place, lower case. */
const placeWords = (l: Pick<Listing, "title" | "address">): string[] =>
  [...new Set((`${l.title ?? ""} ${l.address ?? ""}`.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !NAME_STOP.has(w)))];

/** The text names the listing: two of its place words (or all of them, when it has only one) appear in it. */
function namesListing(text: string, l: Pick<Listing, "title" | "address">): boolean {
  const words = placeWords(l);
  if (!words.length) return false;
  const said = new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  return words.filter((w) => said.has(w)).length >= Math.min(2, words.length);
}

/** A size ("640 sq ft") is wording a request uses too, so it is no advert sign for isOwnListingAdvert. */
const SQ_FT = /\bsq\.?\s*f(?:t|eet)\b/gi;

/**
 * True when an ask is the listing's own advert come back as a request: the ask text has advert wording (any of it, even when
 * asking words kept looksLikeAdvert false, but not a size alone), its budget is the listing's price in the same currency, and
 * either its stated floor size is the listing's square feet or the text names the listing (its title or address). Pure. Automatch
 * drops such a pair.
 */
export function isOwnListingAdvert(ask: Pick<AutomatchAsk, "text" | "budget" | "currency" | "floor">, l: Pick<Listing, "title" | "address" | "price" | "currency" | "squareFeet">): boolean {
  const text = ask.text ?? "";
  if (!ADVERT_WORDS.test(text.replace(SQ_FT, " ")) || !l.price || ask.budget == null) return false;
  if (ask.budget !== l.price || ask.currency !== String(l.currency).toUpperCase()) return false;
  const floor = listingFloorSqft(l);
  const sameFloor = floor != null && (ask.floor?.min ?? ask.floor?.max) === floor;
  return sameFloor || namesListing(text, l);
}

/**
 * A demand record as an ask, or null when it can't be matched: parked or ignored, an advert (looksLikeAdvert on its original text),
 * no sale or rent (a shortlet, or none), or no place (area, else development, else a pending matchArea guess). A price with no currency is read as TTD, as the matcher reads it.
 */
export function askOf(d: DemandRow): AutomatchAsk | null {
  if (excludedDemand(d) || looksLikeAdvert(d.originalText)) return null;
  const parsed = (d.area || d.development || "").trim();
  const guessed = (d.matchArea ?? "").trim();
  const area = parsed || guessed;
  const listingType = d.listingType === "rent" ? "rent" : d.listingType === "sale" ? "sale" : null;
  if (!area || !listingType) return null;
  const furnishing = [d.furnishing, d.notes, d.originalText].map((s) => s?.trim()).filter((s): s is string => !!s).join("\n");
  return {
    id: d.id,
    area,
    ...(!parsed && guessed ? { areaGuess: true as const } : {}),
    beds: d.beds,
    ...(d.bedsMax != null ? { bedsMax: d.bedsMax } : {}),
    ...(d.lotSqftMin != null || d.lotSqftMax != null ? { lot: { min: d.lotSqftMin ?? null, max: d.lotSqftMax ?? null } } : {}),
    ...(d.floorSqftMin != null || d.floorSqftMax != null ? { floor: { min: d.floorSqftMin ?? null, max: d.floorSqftMax ?? null } } : {}),
    budget: d.price,
    currency: d.currency?.toUpperCase() === "USD" ? "USD" : "TTD",
    type: d.type,
    listingType,
    ...(furnishing ? { furnishing } : {}),
    lastSeenAt: d.lastSentAt,
    ...(d.firstSentAt ? { postedAt: d.firstSentAt } : {}),
    ...(d.senderPhone ? { sender: d.senderPhone } : {}),
    ...(d.timesSeen != null ? { posts: d.timesSeen } : {}),
    ...((d.originalText ?? "").trim() ? { text: (d.originalText ?? "").trim() } : {}),
  };
}

/* ---------------- thin results: what to widen ---------------- */

/** A result is strong with WIDEN_COUNT matches at WIDEN_SCORE or more (so its top is at that too); otherwise it is thin. */
export const WIDEN_SCORE = 70;
export const WIDEN_COUNT = 3;

/** One change that would widen a brief: a stable id, staff-facing words, and the brief fields to merge on (`patch`). */
export type WidenSuggestion = { id: string; label: string; description: string; patch: Record<string, unknown> };

/**
 * The changes that would widen a thin brief, each ready to merge onto the brief, in this order: WhatsApp Inventory, Online Search, the
 * budget ceiling 15% higher (only when there is one), one bedroom fewer (from 2 beds up), and each region a specific place the brief names
 * sits in. Null when the result is strong. `scores` are the returned matches' scores (null where a market gave none). Pure: `regionOf`
 * is the caller's local lookup, and a region the brief already has is not suggested.
 */
export function widenSuggestions(b: {
  sources: readonly string[];
  locations: readonly string[];
  budgetMax: number | null;
  currency: "TTD" | "USD";
  bedrooms: number | null;
  scores: readonly (number | null)[];
  regionOf: (place: string) => string | null;
}): WidenSuggestion[] | null {
  if (b.scores.filter((s) => s != null && s >= WIDEN_SCORE).length >= WIDEN_COUNT) return null;
  const out: WidenSuggestion[] = [];
  if (!b.sources.includes("whatsapp")) out.push({ id: "include-whatsapp", label: "Add WhatsApp Inventory", description: "Also look at the offers posted to WhatsApp.", patch: { sources: [...b.sources, "whatsapp"] } });
  if (!b.sources.includes("online")) out.push({ id: "include-online", label: "Add Online Search", description: "Also look at other agencies' listings.", patch: { sources: [...b.sources, "online"] } });
  if (b.budgetMax != null) {
    const wider = Math.round(b.budgetMax * 1.15);
    out.push({ id: "widen-budget", label: "Raise the budget by 15%", description: `Look up to ${shortMoney(wider, b.currency)} instead of ${shortMoney(b.budgetMax, b.currency)}.`, patch: { budget_max: wider } });
  }
  if (b.bedrooms != null && b.bedrooms >= 2) out.push({ id: "relax-bedrooms", label: "Allow one bedroom fewer", description: `Also look at homes with ${b.bedrooms - 1} bedrooms.`, patch: { bedrooms_min: b.bedrooms - 1 } });
  const seen = new Set(b.locations.map(areaKey));
  for (const place of b.locations) {
    if (parseRegion(place) || isCentralAreaGroup(place) || /^(trinidad|tobago)$/i.test(place)) continue;
    const region = b.regionOf(place);
    if (!region || seen.has(areaKey(region))) continue;
    seen.add(areaKey(region));
    out.push({ id: `expand-region-${region.toLowerCase().replace(/[^a-z]+/g, "-")}`, label: `Add ${region} to the location`, description: `${place} is in ${region}: also look across ${region}.`, patch: { location: [...b.locations, region] } });
  }
  return out;
}
