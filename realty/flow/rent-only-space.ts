/**
 * Plaza and mall spaces are always rentals. When the CRM has one typed as a sale, our listing must still never be matched
 * to a buy ask, so the matchers (live-match.ts fitsOurListing, match.ts fitsOurs, observe.ts veryStrongOurListings) read this.
 *
 * It is title-based and only ever narrows what can match: a title with a plaza or mall word, on a commercial listing, that does not
 * itself say "for sale". The address and the area are never read. The listing type is not read either, because the CRM's type is the
 * thing being guarded against. A plaza whose title has none of these words (e.g. "The Village at ...") is not caught here: fix its
 * listing type in the CRM instead. Pure. Portable: no node:*, no next, no bare process.
 */

export const RENT_ONLY_SPACE_RE = /\b(plaza|plazas|shoppes?|mall|malls|shopping\s+(?:centre|center|plaza|mall|complex|court))\b/i;

const FOR_SALE_RE = /\bfor\s+sale\b/i;

/**
 * True when the listing is a plaza or mall space that may only be rented: the title names a plaza or mall, the listing is commercial
 * (propertyKind or usage), and the title does not say "for sale". Only the title is read.
 */
export function isRentOnlySpace(l: { title: string; listingType: string | null | undefined; propertyKind?: string | null; usage?: string | null; style?: string | null }): boolean {
  const title = l.title ?? "";
  if (!RENT_ONLY_SPACE_RE.test(title)) return false;
  if (l.propertyKind !== "commercial" && l.usage !== "commercial") return false;
  return !FOR_SALE_RE.test(title);
}
