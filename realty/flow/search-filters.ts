import { SQFT_PER_ACRE } from "./size.ts";
import { parseFurnishing, type FurnishKind } from "./furnishing.ts";

/**
 * The CRM's search filters for the WhatsApp search, as the Desk reads them: style, usage, features, furnished status, floor size
 * and lot size. The code lists match the CRM and the staff MCP. The Desk's rows carry no tags, so each code maps to the Desk's
 * own fields (type, property class) and to words in the post: a feature is a text match on the post (the search_text FTS), not a
 * tag. Pure and portable: the store builds the SQL from these tables (search-store.ts).
 */

export const STYLES = ["apartment-townhouse", "house", "land", "office-building", "office-space", "venue", "warehouse"] as const;
export type StyleKey = (typeof STYLES)[number];

export const USAGES = ["residential", "commercial", "agricultural"] as const;
export type UsageKey = (typeof USAGES)[number];

export const FEATURE_CODES = [
  "pet_friendly",
  "security",
  "gated_compound",
  "parking_spaces",
  "kitchen_apps",
  "office_space",
  "utilities_included",
  "pool",
  "gym",
  "garden",
  "balcony",
] as const;
export type FeatureCode = (typeof FEATURE_CODES)[number];

export const FURNISHED_CODES = ["FF", "FFE", "SF", "UF"] as const;
export type FurnishedCode = (typeof FURNISHED_CODES)[number];

export const LOT_UNITS = ["acres", "sq_ft"] as const;
export type LotUnit = (typeof LOT_UNITS)[number];

/**
 * One class of rows: the Desk type words it takes (the `type` column), whether a commercial row counts (type or property class
 * commercial), and words a row's post must also have (any of them, through the FTS). A word ending in * is a prefix.
 */
export type ClassRule = { types: readonly string[]; commercial?: boolean; text?: readonly string[] };

/** The style -> rule table. Commercial styles are commercial rows that also say the word in the post. */
export const STYLE_RULES: Record<StyleKey, ClassRule> = {
  "apartment-townhouse": { types: ["apartment", "townhouse", "condo"] },
  house: { types: ["house"] },
  land: { types: ["land"] },
  "office-building": { types: [], commercial: true, text: ["office building", "office block", "offices"] },
  "office-space": { types: [], commercial: true, text: ["office", "office space"] },
  venue: { types: [], commercial: true, text: ["venue", "hall", "event space"] },
  warehouse: { types: [], commercial: true, text: ["warehouse", "warehousing", "industrial"] },
};

/** The usage -> rule table (residential, commercial, agricultural). */
export const USAGE_RULES: Record<UsageKey, ClassRule> = {
  residential: { types: ["apartment", "house", "townhouse", "condo"] },
  commercial: { types: [], commercial: true },
  agricultural: { types: ["land"], text: ["agricultural", "agriculture", "farm", "farmland", "agri*", "crops", "estate"] },
};

/**
 * Feature code -> the words a post names it with (a text match, not a tag). A row has the feature when its post has any of them.
 * Several features must all be present (ALL: each feature is its own clause in search-store.ts). The codes are the CRM's eleven
 * (FEATURES in the CRM's listingTaxonomy.ts). The Desk's posts carry no feature tags, so this is a text match on the same codes;
 * nothing reads the CRM's property_amenities or property_amenity_relations.
 */
export const FEATURE_TEXT: Record<FeatureCode, readonly string[]> = {
  pet_friendly: ["pet", "pets", "pet friendly"],
  security: ["security", "secure", "cctv", "alarm", "guard", "24 hour"],
  gated_compound: ["gated", "compound"],
  parking_spaces: ["parking", "garage", "carport"],
  kitchen_apps: ["appliances", "kitchen appliances"],
  office_space: ["office"],
  utilities_included: ["utilities"],
  pool: ["pool", "swimming pool"],
  gym: ["gym"],
  garden: ["garden"],
  balcony: ["balcony"],
};

/** The CRM's furnished code -> the parser's kind (parseFurnishing). Flexible and unknown match no code. */
export const FURNISHED_KIND: Record<FurnishedCode, FurnishKind> = { FF: "furnished", FFE: "ffe", SF: "semi", UF: "unfurnished" };

/** Canonical sq ft per unit of a lot size bound: acres x 43,560, sq ft as it is. */
export const LOT_UNIT_SQFT: Record<LotUnit, number> = { acres: SQFT_PER_ACRE, sq_ft: 1 };

/**
 * An FTS match expression for a list of words: ("pool" OR "swimming pool"). A word ending in * is a prefix ("agri"*). The words
 * come from the tables above, never from a request, so they carry no quotes.
 */
export function ftsPhrases(terms: readonly string[]): string {
  return `(${terms.map((t) => (t.endsWith("*") ? `"${t.slice(0, -1)}"*` : `"${t}"`)).join(" OR ")})`;
}

/** A row's furnished code from its notes and original text (the same wording the Desk reads), or null when it isn't one of the four. */
export function furnishedCodeOf(notes: string | null | undefined, originalText: string | null | undefined): FurnishedCode | null {
  const kind = parseFurnishing(`${notes ?? ""} ${originalText ?? ""}`);
  for (const code of FURNISHED_CODES) if (FURNISHED_KIND[code] === kind) return code;
  return null;
}

/** A style, usage, feature or furnished word as the table keys: trimmed, lower-case, spaces and underscores as hyphens. */
const dashed = (raw: string) => raw.trim().toLowerCase().replace(/[\s_]+/g, "-");

export function parseStyle(raw: string): StyleKey | null {
  const v = dashed(raw);
  return (STYLES as readonly string[]).includes(v) ? (v as StyleKey) : null;
}

export function parseUsage(raw: string): UsageKey | null {
  const v = dashed(raw);
  return (USAGES as readonly string[]).includes(v) ? (v as UsageKey) : null;
}

/** A feature code: the label with spaces or hyphens is accepted as the code (pool, gated compound -> gated_compound). */
export function parseFeature(raw: string): FeatureCode | null {
  const v = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (FEATURE_CODES as readonly string[]).includes(v) ? (v as FeatureCode) : null;
}

export function parseFurnishedCode(raw: string): FurnishedCode | null {
  const v = raw.trim().toUpperCase();
  return (FURNISHED_CODES as readonly string[]).includes(v) ? (v as FurnishedCode) : null;
}

/** acres (or acre) and sq_ft (or sqft, sq ft); anything else is null. */
export function parseLotUnit(raw: string): LotUnit | null {
  const v = dashed(raw).replace(/-/g, "_");
  if (v === "acres" || v === "acre") return "acres";
  if (v === "sq_ft" || v === "sqft" || v === "sq_feet") return "sq_ft";
  return null;
}
