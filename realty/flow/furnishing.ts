/**
 * Furnishing for Automatch rental scoring and Desk labels. The four categories are FF, FFE, SF and UF.
 * Listings use the CRM's `furnished_status` (mapped to `Listing.furnishing`). Asks use the wording on
 * the demand (notes and original text, or an explicit `furnishing` field).
 *
 * Semi / partly furnished (and standalone "SF" / "SS") is a middle state: no penalty against either
 * hard state, and none when both sides are semi. Unknown, null, or flexible wording that names more
 * than one state ("FF or SF", "UF or SF", "furnished or unfurnished") is no penalty.
 *
 * FFE (fully furnished and equipped) is its own kind, distinct from FF, for labels and parsing.
 * For scoring, FF and FFE are the same both ways (no penalty either direction). FF/FFE vs UF is a
 * 15-point hard mismatch, either direction.
 */

export type FurnishKind = "furnished" | "ffe" | "unfurnished" | "semi" | "flexible" | "unknown";

/** Points taken off a rental score when one side is furnished/FFE and the other is unfurnished. */
export const FURNISHING_MISMATCH_PENALTY = 15;

/** A hard FF/FFE vs UF mismatch cannot reach a strong match (75). Cap is STRONG - 1. */
export const FURNISHING_MISMATCH_SCORE_CAP = 74;

/** Phrase stored in listing features when the owner is willing to furnish or unfurnish. */
export const FURNISHING_FLEXIBLE_TAG = "Furnishing flexible";

const FLEXIBLE_STATUS = /^\s*flexib(?:le|ility)\s*$/i;
const FURNISHING_FLEXIBLE_PHRASE =
  /\bfurnishing[- ]flexib(?:le|ility)\b|\bflexib(?:le|ility)\b[^\n.]{0,40}\bfurnish|\bfurnish[^\n.]{0,40}\bflexib(?:le|ility)\b/i;
const WILLING_FURNISH =
  /\bwilling to (?:un-?furnish(?:ed)?|furnish(?:ed)?)\b|\b(?:can|could) (?:be )?(?:un-?furnished|furnished)\b/i;

function hasFlexibleIntent(text: string): boolean {
  if (!text) return false;
  if (FLEXIBLE_STATUS.test(text) || FURNISHING_FLEXIBLE_PHRASE.test(text)) return true;
  const stripped = text.replace(/\bnot\s+willing\b/gi, " ");
  return WILLING_FURNISH.test(stripped);
}

/** True when the listing is marked willing to furnish or unfurnish (flag, status, or features). */
export function listingIsFurnishingFlexible(l: {
  furnishingFlexible?: boolean;
  furnishing?: string | null;
  amenities?: string[] | string | null;
}): boolean {
  if (l.furnishingFlexible) return true;
  if (hasFlexibleIntent(l.furnishing ?? "")) return true;
  const am = Array.isArray(l.amenities) ? l.amenities.join("\n") : (l.amenities ?? "");
  return hasFlexibleIntent(am) || new RegExp(`\\b${FURNISHING_FLEXIBLE_TAG.replace(/ /g, "[- ]")}\\b`, "i").test(am);
}


/** Desk labels for the four categories, plus Flexible and Unknown. */
export const FURNISHING_LABELS: Record<FurnishKind, string> = {
  furnished: "FF · Fully furnished",
  ffe: "FFE · Fully furnished & equipped",
  semi: "SF · Semi-furnished",
  unfurnished: "UF · Unfurnished",
  flexible: "Flexible",
  unknown: "Unknown",
};

export function furnishingLabel(kind: FurnishKind): string {
  return FURNISHING_LABELS[kind];
}

const UNFURNISHED = /\b(?:floorunfurnished|un-?furnish(?:ed)?|not\s+(?:fully\s+)?furnished)\b/i;
/** Standalone "UF" or "U/F". */
const UNFURNISHED_ABBR = /(^|[^\w])(?:UF|U\s*\/\s*F)([^\w]|$)/i;
const SEMI = /\b(?:semi[\s-]*furnished|part(?:ly|ially)?[\s-]*furnished)\b/i;
/** Standalone "SS", plus slash forms "S/F" and "S|F". Bare "SF" is handled after square-footage is stripped. */
const SEMI_SLASH = /(^|[^\w])(?:SS|S\s*[\/|]\s*F)([^\w]|$)/i;
const SEMI_SF = /(^|[^\w])SF([^\w]|$)/i;
const FURNISHED = /\b(?:full(?:y)?\s+furnished|furnished)\b/i;
/** Standalone "FF" or "F/F" — not F/F/E, which is FFE. */
const FURNISHED_ABBR = /(^|[^\w])(?:FF|F\s*\/\s*F)(?!\s*[\/.]\s*E)([^\w]|$)/i;

/** "fully furnished and equipped", "furnished & equipped", "fully equipped and furnished". */
const FFE_PHRASE =
  /\b(?:full(?:y)?\s+)?furnished\s*(?:,)?\s*(?:and|&)\s*(?:fully\s+)?equipped\b|\bfully\s+equipped\s*(?:,)?\s*(?:and|&)\s*(?:full(?:y)?\s+)?furnished\b/i;
/**
 * Standalone FFE, F/F/E, F.F.E, FF/E, FF | FE, FF/FE, FF|FE.
 * "FF | FE" is furnished-and-equipped shorthand, not two states.
 */
const FFE_ABBR = /(^|[^\w])(?:FFE|F(?:\s*[./]\s*)F(?:\s*[./]\s*)E|FF\s*[\/|]\s*F?E)([^\w]|$)/i;
const FULLY_EQUIPPED = /\bfully\s+equipped\b/i;

/** Drop "2000 sf" / "20,000 SF" so square footage is not read as semi-furnished. */
function withoutSquareFeet(text: string): string {
  return text.replace(/\d[\d,]*\s*SF\b/gi, " ");
}

function hasFfe(text: string): boolean {
  if (FFE_PHRASE.test(text) || FFE_ABBR.test(text)) return true;
  // "Fully equipped" alone next to fully furnished or FF is FFE; "fully equipped" by itself is not.
  if (!FULLY_EQUIPPED.test(text)) return false;
  const withoutEquipped = text.replace(FULLY_EQUIPPED, " ");
  return FURNISHED.test(withoutEquipped) || FURNISHED_ABBR.test(withoutEquipped) || /\bfull(?:y)?\s+furnished\b/i.test(withoutEquipped);
}

/**
 * The furnishing state of a listing field or a stretch of ask text. Ambiguous wording that names
 * more than one state ("furnished or unfurnished") is flexible, so it does not penalize.
 */
export function parseFurnishing(raw: string | null | undefined): FurnishKind {
  const text = withoutSquareFeet((raw ?? "").trim());
  if (!text) return "unknown";
  if (hasFlexibleIntent(text)) return "flexible";

  const unfurnished = UNFURNISHED.test(text) || UNFURNISHED_ABBR.test(text);
  const semi = SEMI.test(text) || SEMI_SLASH.test(text) || SEMI_SF.test(text);
  const ffe = hasFfe(text);
  // Strip FFE, semi and unfurnished so "F/F/E" / "furnished and equipped" / "not furnished" do not also count as FF.
  const rest = text
    .replace(FFE_PHRASE, " ")
    .replace(FFE_ABBR, "$1 $2")
    .replace(FULLY_EQUIPPED, " ")
    .replace(SEMI, " ")
    .replace(SEMI_SLASH, "$1 $2")
    .replace(SEMI_SF, "$1 $2")
    .replace(UNFURNISHED, " ")
    .replace(UNFURNISHED_ABBR, "$1 $2");
  let furnished = FURNISHED.test(rest) || FURNISHED_ABBR.test(rest);
  // FFE already includes being furnished. Leftover FF only counts as a second state when it's an alternative ("FF or FFE").
  if (ffe && furnished) {
    const alt = /\b(?:or|\/)\s*(?:ff|f\s*\/\s*f|full(?:y)?\s+furnished|furnished)\b|\b(?:ff|f\s*\/\s*f|full(?:y)?\s+furnished|furnished)\b\s*(?:or|\/)/i;
    if (!alt.test(text)) furnished = false;
  }

  const named = [unfurnished, semi, ffe, furnished].filter(Boolean).length;
  if (named > 1) return "flexible";
  if (unfurnished) return "unfurnished";
  if (semi) return "semi";
  if (ffe) return "ffe";
  if (furnished) return "furnished";
  return "unknown";
}

const HARD: Record<"furnished" | "ffe" | "unfurnished", string> = {
  furnished: "FF",
  ffe: "FFE",
  unfurnished: "UF",
};

function isHard(k: FurnishKind): k is "furnished" | "ffe" | "unfurnished" {
  return k === "furnished" || k === "ffe" || k === "unfurnished";
}

/**
 * The rental-only deduction. Sales, unknown, flexible, semi on either side, same-state, and FF vs
 * FFE either way are 0. Furnished/FFE vs unfurnished (either direction) is 15.
 */
export function furnishingMismatchPenalty(
  listingType: "sale" | "rent",
  askText: string | null | undefined,
  listingText: string | null | undefined,
): { points: number; text: string | null } {
  if (listingType !== "rent") return { points: 0, text: null };
  const ask = parseFurnishing(askText);
  const listing = parseFurnishing(listingText);
  if (ask === "unknown" || listing === "unknown" || ask === "flexible" || listing === "flexible" || ask === "semi" || listing === "semi") {
    return { points: 0, text: null };
  }
  if (ask === listing) return { points: 0, text: null };
  // FF and FFE score the same both ways.
  if ((ask === "furnished" || ask === "ffe") && (listing === "furnished" || listing === "ffe")) {
    return { points: 0, text: null };
  }
  if (isHard(ask) && isHard(listing)) {
    return { points: FURNISHING_MISMATCH_PENALTY, text: `${HARD[ask]} ask vs ${HARD[listing]} listing` };
  }
  return { points: 0, text: null };
}

/**
 * A furnished (FF) or furnished-and-equipped (FFE) rental ask is not shown a semi-furnished (SF) or unfurnished (UF) listing at all:
 * the pair is left out of Auto-Match (a miss, not a penalty). Rentals only. A listing marked furnishing-flexible, a listing whose
 * furnishing is blank or unknown, and an ask that is unknown, flexible ("FF or SF") or semi are never excluded. The other way round
 * (a UF ask against an FF listing) keeps the 15-point penalty and the cap of furnishingMismatchPenalty.
 */
export function furnishedAskMissesListing(
  listingType: "sale" | "rent",
  askText: string | null | undefined,
  l: { furnishing?: string | null; furnishingFlexible?: boolean; amenities?: string[] | string | null },
): boolean {
  if (listingType !== "rent") return false;
  const ask = parseFurnishing(askText);
  if (ask !== "furnished" && ask !== "ffe") return false;
  if (listingIsFurnishingFlexible(l)) return false;
  const listing = parseFurnishing(l.furnishing);
  return listing === "semi" || listing === "unfurnished";
}
