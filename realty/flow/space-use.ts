/**
 * The kind of commercial space in Auto-Match: a warehouse ask is not sent office or retail space, and an office ask is not sent a
 * warehouse (office feedback, Wendy). Where the listing's use is unclear the pair is held for the agent to check, not dropped.
 *
 * Only a commercial ask and a commercial listing are checked. A residential or land pair is left to the existing kind check
 * (categoryOfListing, live-match.ts). Pure: no store, no network, no send. Portable: no node:*, no next.
 */

import { categoryOfListing, categoryOfRequest } from "./live-match.ts";
import type { Listing } from "./source.ts";
import type { SizeHold } from "./size-gate.ts";

export type SpaceUse = "warehouse" | "office" | "retail";

/** Whole words, case-insensitive. Tight on purpose: a word not listed here says nothing about the kind of space. */
const WORDS: [SpaceUse, RegExp][] = [
  ["warehouse", /\b(warehouses?|warehousing|industrial|storage|distribution (?:centre|center)s?|factory|bonded)\b/i],
  ["office", /\boffices?\b/i],
  ["retail", /\b(retail|shops?|shoppes?|showrooms?|store ?fronts?)\b/i],
];

/** The space uses the text names. "Warehouse and offices" names warehouse and office. Pure. */
export function spaceUsesNamed(text: string): Set<SpaceUse> {
  const uses = new Set<SpaceUse>();
  for (const [use, re] of WORDS) if (re.test(text)) uses.add(use);
  return uses;
}

/**
 * The CRM's style as a space use. Only the three commercial styles say anything; house, apartment-townhouse, land and venue say
 * nothing here (a venue is not an office or a warehouse, and land is handled by the kind check).
 */
const STYLE_USE = new Map<string, SpaceUse>([
  ["warehouse", "warehouse"],
  ["office-building", "office"],
  ["office-space", "office"],
]);

/**
 * The commercial kind an ask names, when it names one only: "warehouse" (warehouse, storage, industrial…) or "office". Null when the ask
 * is not commercial, names both kinds, names retail too, or names none, so there is no use check. The text is read when it has
 * words, else the type. A commercial ask is one the CRM kind says commercial, or one whose own type is a warehouse or an office:
 * categoryOfRequest reads "warehouse" as residential, so the type's words are checked as well.
 */
export function askSpaceUse(ask: { text?: string; type?: string | null }): "warehouse" | "office" | null {
  const commercial = categoryOfRequest(ask.type ?? null, null) === "commercial" || spaceUsesNamed(ask.type ?? "").size > 0;
  if (!commercial) return null;
  const named = spaceUsesNamed(ask.text?.trim() ? ask.text : (ask.type ?? ""));
  const warehouse = named.has("warehouse");
  const office = named.has("office");
  const retail = named.has("retail");
  if (warehouse && !office && !retail) return "warehouse";
  if (office && !warehouse && !retail) return "office";
  return null;
}

/**
 * The space uses a listing shows: its CRM style, UNION the words named in its title. A conflict (a warehouse style with "Office" in
 * the title) gives both, so it never excludes on a conflict.
 *
 * Deliberately not read from the features list or usage. The only space feature (office_space) is also on warehouses that have an
 * office section, so it would wrongly rule a warehouse out for an office ask. Usage is only residential, commercial or agricultural,
 * which says nothing about warehouse or office.
 */
export function listingSpaceUses(l: Pick<Listing, "style" | "usage" | "title" | "propertyKind" | "features">): Set<SpaceUse> {
  const uses = spaceUsesNamed(l.title);
  const fromStyle = l.style ? STYLE_USE.get(l.style) : undefined;
  if (fromStyle) uses.add(fromStyle);
  return uses;
}

/** The space-use verdict: the same shape as the size gate's, with a "use" hold. */
export type SpaceUseGate =
  | { verdict: "none" }
  | { verdict: "fits"; text: string }
  | { verdict: "held"; hold: SizeHold }
  | { verdict: "out"; text: string };

/**
 * Whether a listing's kind of space fits what the ask names. "none" when the ask names no commercial kind or the listing is not
 * commercial. "fits" when the listing shows the asked use. "out" when it shows only the other kind (a warehouse ask and an office or
 * retail listing; an office ask and a warehouse listing). A retail-only listing for an office ask is "none": retail can be office-like,
 * so it is not touched. "held" when the listing shows no use at all, so the agent checks it first. Pure.
 */
export function spaceUseGate(ask: { text?: string; type?: string | null }, l: Listing): SpaceUseGate {
  const asked = askSpaceUse(ask);
  if (!asked || categoryOfListing(l) !== "commercial") return { verdict: "none" };
  const uses = listingSpaceUses(l);
  if (uses.has(asked)) return { verdict: "fits", text: `${asked === "warehouse" ? "warehouse" : "office"} space as asked` };
  if (asked === "warehouse") {
    if (uses.has("office")) return { verdict: "out", text: "office space, not the warehouse asked" };
    if (uses.has("retail")) return { verdict: "out", text: "retail space, not the warehouse asked" };
    return { verdict: "held", hold: { kind: "use", text: "Kind of space not stated: confirm it is warehouse or storage space before sending" } };
  }
  if (uses.has("warehouse")) return { verdict: "out", text: "a warehouse, not the office space asked" };
  if (uses.has("retail")) return { verdict: "none" };
  return { verdict: "held", hold: { kind: "use", text: "Kind of space not stated: confirm it is office space before sending" } };
}
