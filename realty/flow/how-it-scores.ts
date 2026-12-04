import { AREAS, DEVELOPMENTS, findBudget, findInterest, type Budget } from "../extract.ts";
import { NEARBY_WRONG_AREA_POINTS } from "./agent-feedback.ts";
import {
  AREA_IN_REGION,
  FAIR,
  BASE_POINTS,
  FEATURE_HIT_MAX,
  FEATURE_HIT_POINTS,
  FEATURE_MISS_MAX,
  FEATURE_MISS_POINTS,
  REGION_ONLY_SCORE_CAP,
  KIND_MISMATCH_PENALTY,
  LOT_BAND,
  LOT_WEIGHT,
  RECENCY_TIERS,
  STRONG,
  WEIGHT,
  bandOf,
  scorePair,
  type AutomatchAsk,
  type Band,
  type Scored,
} from "./automatch.ts";
import { FURNISHING_LABELS, FURNISHING_MISMATCH_PENALTY, FURNISHING_MISMATCH_SCORE_CAP, furnishingMismatchPenalty, type FurnishKind } from "./furnishing.ts";
import { PRICE_BAND } from "./live-match.ts";
import { SIZE_NO_BUDGET_CAP, SIZE_OUT_PENALTY, SIZE_UNDER, SIZE_UNKNOWN_PENALTY, SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL } from "./size-gate.ts";
import type { Listing } from "./source.ts";

/**
 * The Auto-Match "How it scores" guide: every figure is taken from the live scoring constants
 * (WEIGHT, STRONG, FAIR, AREA_IN_REGION, RECENCY_TIERS, PRICE_BAND, the furnishing and kind penalties,
 * and NEARBY_WRONG_AREA_POINTS). The worked examples call scorePair. Portable: no node:*, no next.
 */

export type ScoreFactor = {
  id: "area" | "price" | "beds" | "saleRent" | "kind" | "recency" | "lot" | "features";
  label: string;
  points: number;
  detail: string;
  /** Scored only when the request and the listing both give the figure. Not part of the 100 (see lotBasis). */
  optional?: boolean;
};

export type GlossaryEntry = { term: string; meaning: string };

export type WorkedExample = {
  id: string;
  title: string;
  ask: string;
  listing: string;
  result: Scored;
  band: Band | null;
};

export type HowItScoresGuide = {
  strong: number;
  fair: number;
  factors: readonly ScoreFactor[];
  maxPoints: number;
  /** The lot part: its points, the share a lot may fall short before it scores 0, and the total it is scaled from when present. */
  lot: { points: number; bandPercent: number; outOf: number };
  priceBandPercent: number;
  nearbyPoints: number;
  regionPoints: number;
  extraBedPoints: number;
  furnishing: {
    labels: typeof FURNISHING_LABELS;
    hardMismatch: number;
    ffeVsFf: number;
    ffEqualsFfe: boolean;
  };
  kindMismatch: { penalty: number };
  recency: readonly { maxDays: number; points: number }[];
  noPenalty: readonly string[];
  teachAndFeedback: readonly string[];
  nearbyWrongAreaPoints: number;
  glossary: readonly GlossaryEntry[];
  examples: readonly WorkedExample[];
};

const nearbyPoints = WEIGHT.area / 2;
/** The square footage under-cutoff as a whole percent (30): the copy names it, so it follows SIZE_UNDER. */
const SIZE_UNDER_PERCENT = Math.round(SIZE_UNDER * 100);
/** Live deductions, from the real penalty function (so a 0 FF↔FFE rule does not need its own constant). */
const hardMismatch: number = furnishingMismatchPenalty("rent", "FF", "UF").points;
const ffeVsFf: number = furnishingMismatchPenalty("rent", "FFE", "FF").points;
const ffVsFfe: number = furnishingMismatchPenalty("rent", "FF", "FFE").points;
const extraBedPoints = WEIGHT.beds / 2;
const priceBandPercent = Math.round(PRICE_BAND * 100);
const lotBandPercent = Math.round(LOT_BAND * 100);

function pointsWord(n: number): string {
  return n === 1 ? "1 point" : `${n} points`;
}

function recencyDetail(): string {
  const parts = RECENCY_TIERS.map(([maxDays, points], i) => {
    const from = i === 0 ? 0 : (RECENCY_TIERS[i - 1]?.[0] ?? 0) + 1;
    if (i === 0) return `${pointsWord(points)} if posted in the last ${maxDays} days`;
    return `${pointsWord(points)} up to ${maxDays} days`;
  });
  return `${parts.join("; ")}. Older than ${RECENCY_TIERS[RECENCY_TIERS.length - 1]?.[0]} days, or with no posted date, scores 0.`;
}

function furnishingNoPenaltyLine(): string {
  if (ffeVsFf === 0) {
    return "FF and FFE are treated as the same: no penalty either way. Flexible wording such as “FF or SF”, posts that do not say, and sales get no furnishing penalty, and a request that asks for SF or UF takes no penalty against an SF listing.";
  }
  return `An FFE listing fully meets an FF request (no penalty). An FFE request against a plain FF listing loses ${pointsWord(ffeVsFf)}. Flexible wording such as “FF or SF”, posts that do not say, and sales get no furnishing penalty, and a request that asks for SF or UF takes no penalty against an SF listing.`;
}

export function scoreFactors(): ScoreFactor[] {
  return [
    {
      id: "area",
      label: "Area",
      points: WEIGHT.area,
      detail: `Same named place: ${pointsWord(WEIGHT.area)}. A region named as the area (for example “North West”): ${pointsWord(AREA_IN_REGION)}, and such a request cannot reach a strong match (it is capped at ${REGION_ONLY_SCORE_CAP}). Nearby, including a place inside the place asked for (a listing in Maraval for a Port of Spain request): ${pointsWord(nearbyPoints)}. Area not checked: 0.`,
    },
    {
      id: "price",
      label: "Budget",
      points: WEIGHT.price,
      detail: `The listing at or under the budget (or anywhere inside a range) scores ${pointsWord(WEIGHT.price)}. A listing up to ${priceBandPercent}% under the budget (or under a range's floor) is still matched; under a range's floor it scores less, falling in a straight line to 0 at ${priceBandPercent}% under. Over the budget the score falls in a straight line to 0 at ${priceBandPercent}% over. A listing more than ${priceBandPercent}% over, or more than ${priceBandPercent}% under, is not matched. A missing price or budget, or a floor with no ceiling, scores 0. A bare $ is TT dollars; amounts marked US or USD are US dollars. Money is compared in TT dollars.`,
    },
    {
      id: "beds",
      label: "Bedrooms",
      points: WEIGHT.beds,
      detail: `Any bedroom count in the asked range (or the exact figure) scores ${pointsWord(WEIGHT.beds)}. One more bedroom than the most asked: ${pointsWord(extraBedPoints)}. Fewer than asked, or more than one extra, or missing beds: 0.`,
    },
    {
      id: "saleRent",
      label: "Sale or rent",
      points: WEIGHT.saleRent,
      detail: `Sale versus rent must already agree for a pair to be considered, so this is ${pointsWord(WEIGHT.saleRent)} on every shown match. A listing's sale or rent is its CRM deal (buy or rent) when the CRM gives one, else its listing type.`,
    },
    {
      id: "kind",
      label: "Property type",
      points: WEIGHT.kind,
      detail: `The kind of place agrees: ${pointsWord(WEIGHT.kind)}. A mismatch scores 0. A typeless request that names bedrooms is treated as residential, so it will not match a commercial listing; a typeless request with no bedroom count is not kind-checked and still gets these points. “TH” is read as townhouse. A listing's kind comes from its title, else its CRM style (house, or apartment or townhouse). Its CRM usage (residential, commercial, agricultural) or style (land, office, warehouse, venue) decides residential, commercial or land when it is given, and a listing in the other category is left out of matches, not just scored lower.`,
    },
    {
      id: "features",
      label: "Features",
      points: FEATURE_HIT_MAX,
      optional: true,
      detail: `Only when the request names a feature (pool, gym, garden, balcony, gated, pet friendly, parking, appliances, utilities included, security; office space for a residential request) and the listing lists its features. Each one the listing has adds ${pointsWord(FEATURE_HIT_POINTS)} (up to ${FEATURE_HIT_MAX}). Each one it does not list takes ${pointsWord(FEATURE_MISS_POINTS)} off (up to ${FEATURE_MISS_MAX}). A listing with no features listed is not checked, and no feature excludes a listing. “Security deposit” does not count as security.`,
    },
    {
      id: "recency",
      label: "How recent the request is",
      points: RECENCY_TIERS[0]?.[1] ?? 0,
      detail: recencyDetail(),
    },
    {
      id: "lot",
      label: "Lot size",
      points: LOT_WEIGHT,
      optional: true,
      detail: `Only when the request states a lot size (for example “1 acre” or “10,000 sq ft lot”) and the listing has one. A lot at or above the asked size scores ${pointsWord(LOT_WEIGHT)}; one size is read as the smallest wanted. Below it the score falls in a straight line to 0 once the lot is ${lotBandPercent}% short. A range (“1 to 2 acres”) is full inside it and falls away ${lotBandPercent}% past either end. If the request or the listing gives no lot size, the part is left out: no points, and the match is scored out of the other ${BASE_POINTS}. (A request for a lot size with no lot listed on the listing takes the size penalty described under Square footage, not this part.) When it is included the total is out of ${BASE_POINTS + LOT_WEIGHT}, scaled back to 100. Floor area is not scored.`,
    },
  ];
}

export function scoringGlossary(): GlossaryEntry[] {
  const out: GlossaryEntry[] = [
    { term: "FF", meaning: "Fully furnished (also written F/F)." },
    { term: "FFE / F/F/E", meaning: "Fully furnished and equipped." },
    { term: "SF", meaning: "Semi-furnished. “SF” after a number (for example 1000 sf) is square feet, not furnishing." },
    { term: "UF", meaning: "Unfurnished." },
    { term: "TH", meaning: "Townhouse." },
    { term: "7k", meaning: "7,000. A number with k is thousands; m is millions." },
    { term: "Bare $", meaning: "TT dollars, unless the amount is marked US or USD." },
  ];
  if (AREAS.some((a) => a === "POS")) out.push({ term: "POS", meaning: "Port of Spain (also written P.O.S.)." });
  const owp = DEVELOPMENTS.find((d) => d.aliases.some((a) => a === "OWP"));
  if (owp) out.push({ term: "OWP", meaning: `${owp.name}${owp.parent ? `, in ${owp.parent}` : ""}.` });
  if (AREAS.some((a) => a === "Diego")) out.push({ term: "Diego", meaning: "Diego Martin." });
  out.push({ term: "usual west", meaning: "The west Trinidad band (North West), as are “early west” and “the west”." });
  return out;
}

const EXAMPLE_NOW = new Date("2026-11-30T16:00:00.000-04:00");

function sampleAsk(over: Partial<AutomatchAsk> = {}): Omit<AutomatchAsk, "id"> {
  return {
    area: "Westmoorings",
    beds: 2,
    budget: 9000,
    currency: "TTD",
    type: "apartment",
    listingType: "rent",
    furnishing: "FF",
    lastSeenAt: EXAMPLE_NOW.toISOString(),
    ...over,
  };
}

function sampleListing(over: Partial<Listing> = {}): Listing {
  return {
    id: "how-it-scores-1",
    title: "2 bed apartment, Westmoorings",
    listingType: "rent",
    area: "Westmoorings",
    price: 8500,
    currency: "TTD",
    beds: 2,
    baths: 1,
    agentId: 1,
    status: "active",
    url: "https://1on1realtors.com/property/example-westmoorings",
    furnishing: "FF",
    ...over,
  };
}

export function workedExamples(): WorkedExample[] {
  const now = EXAMPLE_NOW;
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const perfect = scorePair(sampleAsk(), sampleListing(), { areaRelation: "same", now });
  const mismatch = scorePair(sampleAsk({ lastSeenAt: daysAgo(40) }), sampleListing({ id: "how-it-scores-2", title: "2 bed apartment, Glencoe", area: "Glencoe", furnishing: "UF" }), {
    areaRelation: "nearby",
    now,
    driveMinutes: 10,
  });
  const capped = scorePair(sampleAsk(), sampleListing({ id: "how-it-scores-3", title: "2 bed apartment, Westmoorings", furnishing: "UF" }), { areaRelation: "same", now });
  const flexible = scorePair(sampleAsk(), sampleListing({ id: "how-it-scores-4", title: "2 bed apartment, Westmoorings", furnishing: "UF", furnishingFlexible: true }), { areaRelation: "same", now });
  const lotAsk = sampleAsk({ area: "Westmoorings", beds: 3, budget: 2_500_000, currency: "TTD", type: "house", listingType: "sale", furnishing: undefined, lot: { min: 10_000, max: null } });
  const lotListing = (id: string, lotSqft: number) =>
    sampleListing({ id, title: "3 bed house, Westmoorings", listingType: "sale", beds: 3, baths: 2, price: 2_400_000, furnishing: undefined, lotSqft });
  const lotShort = scorePair(lotAsk, lotListing("how-it-scores-5", 9_000), { areaRelation: "same", now });
  return [
    {
      id: "same-ff",
      title: "A close rental match",
      ask: "2 bed apartment in Westmoorings, budget TT$9,000, fully furnished, posted today.",
      listing: "2 bed apartment in Westmoorings, listed at TT$8,500, fully furnished.",
      result: perfect,
      band: bandOf(perfect.score),
    },
    {
      id: "nearby-uf",
      title: "Nearby, with a furnishing mismatch",
      ask: "2 bed apartment in Westmoorings, budget TT$9,000, fully furnished, posted 40 days ago.",
      listing: "2 bed apartment in Glencoe (nearby), listed at TT$8,500, unfurnished.",
      result: mismatch,
      band: bandOf(mismatch.score),
    },
    {
      id: "ff-uf-cap",
      title: "A furnishing mismatch cannot be a strong match",
      ask: "2 bed apartment in Westmoorings, budget TT$9,000, fully furnished, posted today.",
      listing: "2 bed apartment in Westmoorings, listed at TT$8,500, unfurnished.",
      result: capped,
      band: bandOf(capped.score),
    },
    {
      id: "ff-uf-flexible",
      title: "The same listing, marked willing to furnish",
      ask: "2 bed apartment in Westmoorings, budget TT$9,000, fully furnished, posted today.",
      listing: "2 bed apartment in Westmoorings, listed at TT$8,500, unfurnished, owner willing to furnish.",
      result: flexible,
      band: bandOf(flexible.score),
    },
    {
      id: "lot-short",
      title: "A lot a little under what was asked",
      ask: "3 bed house in Westmoorings for sale, budget TT$2,500,000, at least 10,000 sq ft of land, posted today.",
      listing: "3 bed house in Westmoorings, listed at TT$2,400,000, on a 9,000 sq ft lot.",
      result: lotShort,
      band: bandOf(lotShort.score),
    },
  ];
}

export function howItScoresGuide(): HowItScoresGuide {
  const factors = scoreFactors();
  return {
    strong: STRONG,
    fair: FAIR,
    factors,
    maxPoints: factors.filter((f) => !f.optional).reduce((n, f) => n + f.points, 0),
    lot: { points: LOT_WEIGHT, bandPercent: lotBandPercent, outOf: BASE_POINTS + LOT_WEIGHT },
    priceBandPercent,
    nearbyPoints,
    regionPoints: AREA_IN_REGION,
    extraBedPoints,
    furnishing: {
      labels: FURNISHING_LABELS,
      hardMismatch,
      ffeVsFf,
      ffEqualsFfe: ffeVsFf === 0 && ffVsFfe === 0,
    },
    kindMismatch: { penalty: KIND_MISMATCH_PENALTY },
    recency: RECENCY_TIERS.map(([maxDays, points]) => ({ maxDays, points })),
    noPenalty: [
      furnishingNoPenaltyLine(),
      `A furnished or FFE rental request is not shown a semi-furnished or unfurnished listing at all (a listing marked “furnishing flexible”, or with no furnishing listed, is still shown). An unfurnished request against a furnished or FFE rental loses ${pointsWord(hardMismatch)}, and the score cannot reach a strong match (it is capped at ${FURNISHING_MISMATCH_SCORE_CAP}). A listing marked “furnishing flexible” (the owner is willing to furnish or unfurnish) takes no furnishing penalty and no cap.`,
      `A request for only a house against an apartment or condo, a request for a standalone house against a townhouse or apartment, or a request for only an apartment against a house loses ${pointsWord(KIND_MISMATCH_PENALTY)}. When the listing's title names no kind, its CRM style counts: a house-only or standalone request against an apartment-or-townhouse listing loses the same, and an apartment request against a house listing does too. A request that names more than one kind, a villa, or “home” alone, and a listing whose type is not known, take no penalty.`,
      "A missing budget, price, area check, bedroom count, or posted date simply scores 0 for that part — it is not an extra penalty. A missing lot size, on either side, is different: the lot part is left out altogether, so it neither adds nor takes away.",
      "A WhatsApp post that lists several clients is stored as one request that mixes them. Until the parser splits such posts, the few known ones are held: they still show here, but are never emailed. The score is not changed.",
      `Square footage is a check, not a score part. When the request names a floor area, a listing more than ${SIZE_UNDER_PERCENT}% under the ask (below ${100 - SIZE_UNDER_PERCENT}% of the least asked) is ${SIZE_OUT_PENALTY == null ? "left out" : `kept with ${pointsWord(SIZE_OUT_PENALTY)} taken off`}. A listing within ${SIZE_UNDER_PERCENT}% under the ask (${100 - SIZE_UNDER_PERCENT}% of the least asked or more) is a fit and is sent automatically, with no confirm needed; one a little under the ask says so. There is no band that is held for the agent to confirm. A listing bigger than a maximum the client stated ("up to X", "no more than X", or the top of a range) is left out. When the request gives no budget, a listing bigger than ${SIZE_NO_BUDGET_CAP} times the size asked is left out. Otherwise a bigger listing is not left out for its size, and the budget check still applies. A listing with no floor area listed, only its land area, a range, a dotted figure such as “10.000”, or an unclear floor area is not held: it is still matched, its note starts “Size unconfirmed”, and it takes ${pointsWord(SIZE_UNKNOWN_PENALTY)} off. On a residential request that never drops a match below Fair: a strong match can fall to Fair, but no lower. A land or commercial request (a warehouse, office, retail, shop, showroom, venue or commercial ask, or a lot-size-only ask), or a land or commercial listing, takes ${pointsWord(SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL)} off instead, also never dropping a match below Fair, so it stays listed. Only a strong match with an unconfirmed size is emailed. A request that names no size is not checked. When the listing is marked as the smallest unit or lot, a figure below the ask still fits and is not left out for its size.`,
    ],
    teachAndFeedback: [
      "Places and nearby pairs taught on the Teach page are used when Auto-Match decides whether a listing is in the same area or nearby, including a taught drive time on a nearby pair.",
      `If an agent marks a match “not a fit” because the area is wrong, later nearby pairs of those two areas drop from ${pointsWord(nearbyPoints)} to ${pointsWord(NEARBY_WRONG_AREA_POINTS)} and the score is worked out again. A same-area pair is not changed.`,
      "If an agent marks a listing unavailable (including a WhatsApp or market listing), that listing is left out of matches. A 1on1 listing stays out until it is re-listed (its price, beds, type or CRM id changes, or it leaves the active list).",
      "If a client is not interested, only that request and that listing are dropped. The listing can still match other requests, and the request can still match other listings.",
      "If the type or size is wrong, later requests on that listing with the same type and bedroom count are also dropped.",
      "If the client is already with another agent, or with another 1on1 agent, later similar requests (same person or a near-duplicate message) on that listing are dropped.",
      "If the listing is over budget, later similar requests on that listing whose budget still does not cover the price are dropped.",
      "If the client is unreachable, later similar requests from the same person are dropped. A different person asking for the same thing can still match.",
      "The same WhatsApp request posted in more than one place, or posted again within two weeks, is treated as one request. Once a listing is marked Contacted, Viewing booked, Already in touch, or Closed, later similar requests on that listing (same person, or a near-duplicate message) are not sent as a new alert.",
      "When the person asking is a 1on1 agent, the match is tagged on the Auto-Match page and is not emailed as an alert.",
    ],
    nearbyWrongAreaPoints: NEARBY_WRONG_AREA_POINTS,
    glossary: scoringGlossary(),
    examples: workedExamples(),
  };
}

/** Shorthand the guide lists, and the furnishing kind parseFurnishing should return for each (used in tests). */
export const FURNISHING_GLOSSARY_PARSE: readonly { term: string; kind: FurnishKind }[] = [
  { term: "FF", kind: "furnished" },
  { term: "F/F", kind: "furnished" },
  { term: "FFE", kind: "ffe" },
  { term: "F/F/E", kind: "ffe" },
  { term: "SF", kind: "semi" },
  { term: "UF", kind: "unfurnished" },
];

export function sampleBudget(text: string): Budget | null {
  return findBudget(text);
}

export function sampleType(text: string): string[] {
  return findInterest(text).types;
}
