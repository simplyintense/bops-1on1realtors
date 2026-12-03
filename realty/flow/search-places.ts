import { placesNamedBy, resolveSearchPlaceIds, umbrellaName, valueInPlace, type PlaceIndex, type PlaceRow } from "./place-index.ts";

/**
 * The area filter of the WhatsApp search, read through the CRM's place list (place-index.ts, ported from the CRM).
 *
 * An asked area is read the CRM's way: an exact whole value (a place name or alias) resolves, and then the place, every place under
 * it, and for an umbrella every member, are in scope. An asked area that is not on the list keeps the old text search.
 *
 * The Desk's rows carry text, not tags, so each stored value (an area, development or match-area text) is read the same way it
 * would be tagged: a value that names a place matches when one of those places is in scope (and never by text); a value that
 * names no place matches when its text contains the asked text. The matching stored values go to SQL as exact values.
 *
 * Pure and portable: the store and the node helper call these.
 */

export type AreaPlace = { name: string; kind: "umbrella" | "place"; region: string | null };

const placeInfo = (p: PlaceRow): AreaPlace => ({ name: p.name, kind: p.kind, region: umbrellaName(p) });

/**
 * The place the asked area names (exact), and the stored values (distinct area, development or match-area texts of one tab) that
 * match it. With no list, or an area that is not on the list, place is null and values empty: the caller runs the old text search.
 */
export function areaPlaceFilter(index: PlaceIndex | null, asked: string | null | undefined, storedValues: readonly string[]): { place: AreaPlace | null; values: string[] } {
  const none: { place: AreaPlace | null; values: string[] } = { place: null, values: [] };
  if (!index || !asked?.trim()) return none;
  const ids = resolveSearchPlaceIds(index, asked);
  const place = index.resolve(asked);
  if (!ids || !place) return none;
  const scope = new Set(ids);
  const values = [...new Set(storedValues)].filter((v) => valueInPlace(placesNamedBy(index, v), v, scope, asked)).sort();
  return { place: placeInfo(place), values };
}

/** The place a text names: the exact whole value, else the first place found in it. */
const firstPlace = (index: PlaceIndex, text: string | null | undefined): PlaceRow | undefined => index.resolve(text) ?? index.findIn(text)[0];

/**
 * The place a row's own text names: its area, else its development, else its match area (the first that names a place), and that
 * place's region. Both null with no list, or when none of the three names a place.
 */
export function rowPlaceOf(index: PlaceIndex | null, r: { area: string | null; development: string | null; matchArea?: string | null }): { place: string | null; region: string | null } {
  if (!index) return { place: null, region: null };
  const p = firstPlace(index, r.area) ?? firstPlace(index, r.development) ?? firstPlace(index, r.matchArea);
  return p ? { place: p.name, region: umbrellaName(p) } : { place: null, region: null };
}
