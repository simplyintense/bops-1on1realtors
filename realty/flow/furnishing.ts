/**
 * Furnished vs unfurnished for Automatch rental scoring. Listings use the CRM's `furnished_status`
 * (mapped to `Listing.furnishing`). Asks use the wording on the demand (notes and original text, or
 * an explicit `furnishing` field).
 *
 * The compared attribute is pluggable: this file parses furnishing. To score finished vs unfinished
 * instead, add a parser with the same `FurnishKind` return type over that field, and pass both sides
 * to `furnishingMismatchPenalty` (or a thin wrapper that calls it). The scorer (`scorePair`) only
 * needs the two raw strings and the listing type.
 *
 * Semi / partly furnished (and standalone "SF" / "SS") is a middle state: no penalty against either
 * hard state, and none when both sides are semi. Unknown or null on either side: no penalty.
 * Flexible wording that names more than one state ("FF or SF", "UF or SF", "furnished or unfurnished")
 * is unknown (no penalty).
 */

export type FurnishKind = "furnished" | "unfurnished" | "semi" | "unknown";

/** Points taken off a rental score when one side is furnished and the other is unfurnished. */
export const FURNISHING_MISMATCH_PENALTY = 10;

const UNFURNISHED = /\b(?:floorunfurnished|un-?furnish(?:ed)?|not\s+(?:fully\s+)?furnished)\b/i;
/** Standalone "UF" or "U/F". */
const UNFURNISHED_ABBR = /(^|[^\w])(?:UF|U\s*\/\s*F)([^\w]|$)/i;
const SEMI = /\b(?:semi[\s-]*furnished|part(?:ly|ially)?[\s-]*furnished)\b/i;
/** Standalone "SS", plus slash forms "S/F" and "S|F". Bare "SF" is handled after square-footage is stripped. */
const SEMI_SLASH = /(^|[^\w])(?:SS|S\s*[\/|]\s*F)([^\w]|$)/i;
const SEMI_SF = /(^|[^\w])SF([^\w]|$)/i;
const FURNISHED = /\b(?:full(?:y)?\s+furnished|furnished)\b/i;
/** Standalone "FF", plus "F/F" and "F/F/E". */
const FURNISHED_ABBR = /(^|[^\w])(?:FF|F\s*\/\s*F(?:\s*\/\s*E)?)([^\w]|$)/i;

/** Drop "2000 sf" / "20,000 SF" so square footage is not read as semi-furnished. */
function withoutSquareFeet(text: string): string {
  return text.replace(/\d[\d,]*\s*SF\b/gi, " ");
}

/**
 * The furnishing state of a listing field or a stretch of ask text. Ambiguous wording that names
 * both hard states ("furnished or unfurnished") is unknown, so it does not penalize.
 */
export function parseFurnishing(raw: string | null | undefined): FurnishKind {
  const text = withoutSquareFeet((raw ?? "").trim());
  if (!text) return "unknown";

  const unfurnished = UNFURNISHED.test(text) || UNFURNISHED_ABBR.test(text);
  const semi = SEMI.test(text) || SEMI_SLASH.test(text) || SEMI_SF.test(text);
  // Strip middle and unfurnished phrases so "semi-furnished" / "not furnished" do not also count as furnished.
  const rest = text
    .replace(SEMI, " ")
    .replace(SEMI_SLASH, "$1 $2")
    .replace(SEMI_SF, "$1 $2")
    .replace(UNFURNISHED, " ")
    .replace(UNFURNISHED_ABBR, "$1 $2");
  const furnished = FURNISHED.test(rest) || FURNISHED_ABBR.test(rest);

  // More than one state named (FF or SF, UF or SF, furnished or unfurnished) is flexible: no penalty.
  if ((unfurnished && furnished) || (unfurnished && semi) || (furnished && semi)) return "unknown";
  if (unfurnished) return "unfurnished";
  if (semi) return "semi";
  if (furnished) return "furnished";
  return "unknown";
}

/**
 * The rental-only deduction when the ask and the listing are a furnished/unfurnished mismatch
 * (either direction). Sales, unknown/null, semi on either side, and same-state pairs are 0.
 */
export function furnishingMismatchPenalty(
  listingType: "sale" | "rent",
  askText: string | null | undefined,
  listingText: string | null | undefined,
): { points: number; text: string | null } {
  if (listingType !== "rent") return { points: 0, text: null };
  const ask = parseFurnishing(askText);
  const listing = parseFurnishing(listingText);
  if (ask === "unknown" || listing === "unknown" || ask === "semi" || listing === "semi" || ask === listing) {
    return { points: 0, text: null };
  }
  const text =
    ask === "furnished" ? "furnished ask vs unfurnished listing" : "unfurnished ask vs furnished listing";
  return { points: FURNISHING_MISMATCH_PENALTY, text };
}
