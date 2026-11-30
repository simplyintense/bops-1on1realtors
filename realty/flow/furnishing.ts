/**
 * Furnishing for Automatch rental scoring and Desk labels. The four categories are FF, FFE, SF and UF.
 * Listings use the CRM's `furnished_status` (mapped to `Listing.furnishing`). Asks use the wording on
 * the demand (notes and original text, or an explicit `furnishing` field).
 *
 * Semi / partly furnished (and standalone "SF" / "SS") is a middle state: no penalty against either
 * hard state, and none when both sides are semi. Unknown, null, or flexible wording that names more
 * than one state ("FF or SF", "UF or SF", "furnished or unfurnished") is no penalty.
 *
 * FFE (fully furnished and equipped) is its own kind, distinct from FF. An FFE listing satisfies an
 * FF ask (no penalty). An FFE ask vs a plain FF listing takes off 3 (FURNISHING_FFE_VS_FF_PENALTY).
 * FFE vs UF is the same 10-point hard mismatch as FF vs UF.
 */

export type FurnishKind = "furnished" | "ffe" | "unfurnished" | "semi" | "flexible" | "unknown";

/** Points taken off a rental score when one side is furnished/FFE and the other is unfurnished. */
export const FURNISHING_MISMATCH_PENALTY = 10;
/** Points taken off when the ask is FFE and the listing is only FF (the listing lacks the equipped part). */
export const FURNISHING_FFE_VS_FF_PENALTY = 3;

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
 * The rental-only deduction. Sales, unknown, flexible, semi on either side, same-state, and an FF
 * ask vs an FFE listing are 0. An FFE ask vs a plain FF listing is 3. Furnished/FFE vs unfurnished
 * (either direction) is 10.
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
  if (ask === "ffe" && listing === "furnished") {
    return { points: FURNISHING_FFE_VS_FF_PENALTY, text: "FFE ask vs FF listing" };
  }
  if (ask === "furnished" && listing === "ffe") return { points: 0, text: null };
  if (isHard(ask) && isHard(listing)) {
    return { points: FURNISHING_MISMATCH_PENALTY, text: `${HARD[ask]} ask vs ${HARD[listing]} listing` };
  }
  return { points: 0, text: null };
}
