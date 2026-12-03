import { areaPlaceFilter, type AreaPlace } from "../flow/search-places.ts";
import type { PlaceIndex } from "../flow/place-index.ts";
import type { Env } from "../flow/env.ts";
import { searchPlaceDirectory } from "./crm-shared.ts";
import type { SearchInput, SearchStore } from "./search-store.ts";

/**
 * The place list every WhatsApp search reads its area through: the CRM's controlled places (crm-shared; null when DESK_CONTROLLED_PLACES
 * is off, there are no CRM settings, or the list can't be read). No Desk-taught aliases: the list is the CRM's, read the CRM's way.
 */
export function placeIndexFor(env: Env): Promise<PlaceIndex | null> {
  return searchPlaceDirectory(env);
}

/**
 * The area filter read through the place list. An asked area that is on the list gets areaValues (the stored values that match it), so
 * the search matches those exact values. Otherwise the input comes back unchanged and place is null, and the search runs its old text match.
 */
export function readAreaFilter(store: SearchStore, input: SearchInput, index: PlaceIndex | null): { input: SearchInput; place: AreaPlace | null } {
  if (!index || !input.area?.trim()) return { input, place: null };
  const { place, values } = areaPlaceFilter(index, input.area, store.areaValues(input.kind ?? "supply"));
  if (!place) return { input, place: null };
  return { input: { ...input, areaValues: values }, place };
}
