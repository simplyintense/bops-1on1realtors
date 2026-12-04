/**
 * The kind of place a typed property type names: land, commercial, or residential. Clients and agents type "Office Building",
 * "Commercial unit or building", "Land/Lot" or "Warehouse", and the CRM stores Commercial, Land or Residential. Land is checked
 * first, so "Commercial land" reads as land. The same words and order as the CRM's propertyCategoryOf (realtyf1on1inalsite
 * supabase/functions/_shared/propertyCategory.ts), so the Desk reads a typed type the way the CRM does, with or without the CRM
 * normalising it first. "Acreage" is added to land (the CRM's acres? does not match it). Pure. Portable: no node:*, no next, no bare process.
 */
export type PropertyCategory = "land" | "commercial" | "residential";

const LAND = /\b(land|lots?|acres?|acreage|parcels?)\b/i;
const COMMERCIAL = /\b(commercial|offices?|warehouses?|warehousing|retail|shops?|showrooms?|industrial|storage)\b/i;

/** Free-text property type to its category. Anything that names neither land nor commercial (house, apartment, condo, empty) is residential. */
export function propertyCategoryOf(text: string | null | undefined): PropertyCategory {
  const t = text ?? "";
  if (LAND.test(t)) return "land";
  if (COMMERCIAL.test(t)) return "commercial";
  return "residential";
}

/**
 * The one property type a client with several typed types is matched on, as the CRM's automatchPropertyType does: "land" or
 * "commercial" when every type is of that category, the first typed value (lower-case) when all are residential, and null when the
 * types are in more than one category (the search is not narrowed to the wrong kind). No types: null.
 */
export function askTypeOf(types: readonly string[]): string | null {
  const typed = types.map((t) => t.trim()).filter(Boolean);
  if (!typed.length) return null;
  const categories = new Set(typed.map(propertyCategoryOf));
  if (categories.size > 1) return null;
  const [category] = categories;
  return category === "residential" ? typed[0].toLowerCase() : category;
}

const SALE_WORDS = new Set(["sale", "for-sale", "forsale", "to-sell", "buy", "to-buy", "purchase", "for-purchase"]);
const RENT_WORDS = new Set(["rent", "for-rent", "forrent", "to-rent", "rental", "for-rental", "lease", "for-lease", "to-lease", "to-let", "for-let"]);

/**
 * A typed sale or rent word as "sale" or "rent": the CRM's for-sale and for-rent, and what a client or agent writes ("For Sale",
 * "for_rent", "To Let", "Buy", "Lease"). Case, spaces, underscores and hyphens don't matter (the CRM's normalizeListingType,
 * plus the to-rent/to-let forms). Anything else, including blank, is null.
 */
export function listingTypeOfWord(value: unknown): "sale" | "rent" | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "-");
  if (SALE_WORDS.has(key)) return "sale";
  if (RENT_WORDS.has(key)) return "rent";
  return null;
}
