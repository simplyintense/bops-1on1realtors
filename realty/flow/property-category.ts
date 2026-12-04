/**
 * The kind of place a typed property type names: land, commercial, or residential. Clients and agents type "Office Building",
 * "Commercial unit or building", "Land/Lot" or "Warehouse", and the CRM stores Commercial, Land or Residential. Land is checked
 * first, so "Commercial land" reads as land. The same words and order as the CRM's propertyCategoryOf (realtyf1on1inalsite
 * supabase/functions/_shared/propertyCategory.ts), so the Desk reads a typed type the way the CRM does, with or without the CRM
 * normalising it first. "Acreage" is added to land (the CRM's acres? does not match it). Pure. Portable: no node:*, no next, no bare process.
 */
export type PropertyCategory = "land" | "commercial" | "residential";

// Same words as the CRM's supabase/functions/_shared/propertyCategory.ts (realtyf1on1inalsite PR #73, head 3aa1fb0). Re-sync when it lands.
const LAND = /\b(land|lots?|acres?|acreage|parcels?|plots?|farm(?:land)?s?|agricultur\w*)\b/i;
const COMMERCIAL = /\b(commercial|offices?|warehouses?|warehousing|retail|shops?|showrooms?|industrial|storage|venues?|halls?|malls?|plaza|factory|restaurants?|bond|bonded|distribution)\b/i;
const RESIDENTIAL = /\b(residential|houses?|homes?|apartments?|apt|condos?|condominiums?|townhouses?|town ?homes?|flats?|villas?|bungalows?|penthouses?|studios?|duplex(?:es)?|cottages?|maisonettes?|bedrooms?)\b/i;
const BUILDING = /\bbuildings?\b/i;

/** Free-text property type to its category. Anything that names neither land nor commercial (house, apartment, condo, empty) is residential. */
export function propertyCategoryOf(text: string | null | undefined): PropertyCategory {
  const t = text ?? "";
  if (LAND.test(t)) return "land";
  if (COMMERCIAL.test(t)) return "commercial";
  // A bare "building" is a commercial building; "apartment building" and "condominium building" are not.
  if (BUILDING.test(t) && !RESIDENTIAL.test(t)) return "commercial";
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

// Same words as the CRM's supabase/functions/_shared/listingType.ts (PR #73). Shortlet is not read here: the Desk's offer and client
// contracts are sale or rent only.
const SALE_WORDS = new Set(["sale", "for-sale", "forsale", "to-sale", "buy", "buying", "to-buy", "for-buy", "purchase", "purchasing", "for-purchase", "to-purchase", "sell", "selling", "to-sell"]);
const RENT_WORDS = new Set(["rent", "for-rent", "forrent", "to-rent", "rental", "rentals", "renting", "lease", "leasing", "for-lease", "to-lease", "let", "to-let", "for-let"]);

export function listingTypeOfWord(value: unknown): "sale" | "rent" | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, "-");
  if (SALE_WORDS.has(key)) return "sale";
  if (RENT_WORDS.has(key)) return "rent";
  return null;
}

export type MarketPropertyType = "house" | "apartment" | "townhouse" | "land" | "commercial";

/**
 * The market's property_type for a typed type: land or commercial by the CRM's words ("Office Building" is commercial), else the one
 * of house, townhouse or apartment (condo, condominium, flat and apt are apartments) the text names. Null when it names none or more
 * than one ("House/Townhouse"), so a search is not narrowed to the wrong kind. Case and spacing don't matter.
 */
export function marketTypeOf(text: string | null | undefined): MarketPropertyType | null {
  const t = text ?? "";
  const category = propertyCategoryOf(t);
  if (category !== "residential") return category;
  const named = new Set<MarketPropertyType>();
  if (/\btown\s?houses?\b/i.test(t)) named.add("townhouse");
  if (/\b(apartments?|apts?|condos?|condominiums?|flats?)\b/i.test(t)) named.add("apartment");
  if (/\b(houses?|bungalows?)\b/i.test(t.replace(/\btown\s?houses?\b/gi, " "))) named.add("house");
  return named.size === 1 ? [...named][0] : null;
}
