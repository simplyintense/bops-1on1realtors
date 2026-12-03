import { areaKey, type Region } from "./areas.ts";
import type { Listing } from "./source.ts";

/**
 * The CRM's controlled place list (public.places / place_aliases / listing_places, Stage 1 of controlled locations), as the Desk
 * reads it: one master list of umbrellas (regions) and places, the old spellings that resolve to them, and each listing's tags.
 * Read only. Used for matching only when DESK_CONTROLLED_PLACES is on (placesEnabled); with it off nothing here is consulted.
 *
 * Area relation of an ask to a listing, by tags (placeAreaRelation):
 *   exact       the listing is tagged exactly with the asked place (Moka ask, Moka listing)                 -> same area, 30
 *   parent-tag  the asked place is an ancestor of the listing's place, or one of its parent tags (Maraval ask, Moka listing)
 *                                                                                                           -> nearby (15), not the same area
 *   inside      the asked place sits inside the listing's exact place (Moka ask, Maraval-only listing)         -> nearby (15)
 *   region      the ask is an umbrella and the listing is tagged in it ("South East" ask, Princes Town listing) -> region (20)
 *   outside     both are known and unrelated: left to the existing rules (taught, directory, coordinates)
 *   other-island / international: never a match (International is its own region; Tobago never meets Trinidad)
 * A listing with no tags, or an ask the list doesn't know, is null: the existing text rules decide, as before.
 *
 * The listing's own words beat a broader tag (namedInListing): when the asked place would be only "inside" the listing's tag (Moka ask,
 * a listing tagged just Maraval) but the listing's title or address names the asked place, it is the same area (30), not nearby (15).
 * The title or address names a place only as a place: not as part of a street ("Moka Road"), not as a landmark it is near ("near Moka",
 * "off Moka", "close to Moka"), and not inside a longer name the list knows.
 *
 * Portable: no node:*, no next, no bare process.
 */

export type PlaceRow = { id: string; slug: string; name: string; kind: "umbrella" | "place"; umbrella_slug: string; parent_id: string | null; active?: boolean };
export type PlaceAliasRow = { place_id: string; alias_norm: string };
export type ListingPlaceRow = { property_id: number | string; place_id: string; is_primary: boolean; relation: "exact" | "parent" | "umbrella" };
export type PlaceTag = { placeId: string; relation: "exact" | "parent" | "umbrella"; isPrimary: boolean };

/** The CRM umbrella slugs and the Desk region each one is. South East and International are regions of their own. */
export const UMBRELLA_REGION: Record<string, Region> = {
  "north-west": "North West",
  "north-east": "North East",
  central: "Central",
  "south-east": "South East",
  "south-west": "South",
  tobago: "Tobago",
  international: "International",
};

/** The CRM's normPlace (src/lib/listingTaxonomy.ts): lower-case ascii words, st -> saint, mt -> mount. Kept identical so aliases match. */
export function normPlace(s: string | null | undefined): string {
  let t = (s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  t = t.replace(/['’`]/g, "");
  t = t.replace(/\b(st|saint)\b\.?/g, "saint").replace(/\b(mt|mount)\b\.?/g, "mount");
  t = t.replace(/&/g, " and ");
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

export class PlaceDirectory {
  readonly byId = new Map<string, PlaceRow>();
  private readonly bySlug = new Map<string, PlaceRow>();
  private readonly byNorm = new Map<string, string>();
  private readonly norms: string[];
  private readonly taught = new Map<string, string>();

  constructor(places: readonly PlaceRow[], aliases: readonly PlaceAliasRow[], taughtAliases: readonly { alias: string; canonical: string }[] = []) {
    for (const p of places) {
      this.byId.set(p.id, p);
      this.bySlug.set(p.slug, p);
    }
    for (const a of aliases) if (this.byId.has(a.place_id) && !this.byNorm.has(a.alias_norm)) this.byNorm.set(a.alias_norm, a.place_id);
    for (const p of places) {
      const n = normPlace(p.name);
      if (n && !this.byNorm.has(n)) this.byNorm.set(n, p.id);
    }
    // Taught area aliases (the Desk's knownTerms) map a phrase to a canonical name; that name is then looked up on the list.
    for (const t of taughtAliases) {
      const k = normPlace(t.alias);
      if (k && !this.byNorm.has(k)) this.taught.set(k, t.canonical);
    }
    this.norms = [...this.byNorm.keys()].sort((a, b) => b.length - a.length);
  }

  get size(): number {
    return this.byId.size;
  }

  get(id: string | null | undefined): PlaceRow | undefined {
    return id ? this.byId.get(id) : undefined;
  }

  /** A copy that also knows the Desk's taught aliases (they are never written back to the CRM). */
  withTaughtAliases(taughtAliases: readonly { alias: string; canonical: string }[]): PlaceDirectory {
    return new PlaceDirectory([...this.byId.values()], [...this.byNorm].map(([alias_norm, place_id]) => ({ alias_norm, place_id })), taughtAliases);
  }

  /**
   * The place an ask's area text names: the whole value (a name or an alias), else a taught alias's canonical name, else the value
   * with a trailing "area" / "and environs" / a region suffix dropped, else the longest place named inside it (never an umbrella).
   */
  resolve(text: string | null | undefined): PlaceRow | null {
    const n = normPlace(text);
    if (!n) return null;
    const whole = this.byNorm.get(n);
    if (whole) return this.byId.get(whole) ?? null;
    const taught = this.taught.get(n);
    if (taught) {
      const t = this.byNorm.get(normPlace(taught));
      if (t) return this.byId.get(t) ?? null;
    }
    const trimmed = n.replace(/\b(area|areas|environs|and environs|district|vicinity)$/g, "").replace(/\s+/g, " ").trim();
    if (trimmed !== n && this.byNorm.has(trimmed)) return this.byId.get(this.byNorm.get(trimmed)!) ?? null;
    // The first part before a comma is the place ("Moka, Maraval", "Couva, Central").
    const first = normPlace(String(text ?? "").split(/[,/(]/)[0]);
    if (first && first !== n && this.byNorm.has(first)) return this.byId.get(this.byNorm.get(first)!) ?? null;
    const padded = ` ${n} `;
    for (const k of this.norms) {
      if (k.length < 4) continue;
      if (!padded.includes(` ${k} `)) continue;
      const p = this.byId.get(this.byNorm.get(k)!);
      if (p && p.kind === "place") return p;
    }
    return null;
  }

  /** Parents of a place up to (not including) its umbrella, nearest first. */
  ancestors(p: PlaceRow): PlaceRow[] {
    const out: PlaceRow[] = [];
    const seen = new Set<string>([p.id]);
    let cur = this.get(p.parent_id);
    while (cur && !seen.has(cur.id) && cur.kind !== "umbrella") {
      out.push(cur);
      seen.add(cur.id);
      cur = this.get(cur.parent_id);
    }
    return out;
  }

  umbrellaOf(p: PlaceRow): PlaceRow | undefined {
    return p.kind === "umbrella" ? p : this.bySlug.get(p.umbrella_slug);
  }

  /** The Desk region of a place (its umbrella's), or null. */
  regionOf(p: PlaceRow): Region | null {
    return UMBRELLA_REGION[p.kind === "umbrella" ? p.slug : p.umbrella_slug] ?? null;
  }

  /**
   * True when `text` (a listing's title or address) names this place, by its name or any of its aliases. Names are read longest first
   * and each word is read once, so a place inside a longer known name ("Maraval Gardens") is not the shorter one. A name used as a
   * street ("Moka Road") or as a landmark the listing is near ("near Moka", "off Moka", "close to Moka") is not the place.
   */
  namedIn(p: PlaceRow, text: string | null | undefined): boolean {
    const padded = ` ${normPlace(text)} `;
    if (padded.trim() === "") return false;
    const used = new Uint8Array(padded.length);
    for (const k of this.norms) {
      if (k.length < 4) continue;
      const needle = ` ${k} `;
      for (let at = padded.indexOf(needle); at !== -1; at = padded.indexOf(needle, at + 1)) {
        const start = at + 1;
        const end = start + k.length;
        if (used.subarray(start, end).some(Boolean)) continue;
        used.fill(1, start, end);
        if (this.byNorm.get(k) !== p.id) continue;
        const next = padded.slice(end + 1).split(" ", 1)[0];
        const before = padded.slice(0, start - 1).trimEnd().split(" ");
        if (STREET_WORDS.has(next) || NEAR_WORDS.has(before[before.length - 1])) continue;
        return true;
      }
    }
    return false;
  }
}

/** A word after a name that makes it a street ("Moka Road"). Read after normPlace, so "st" is already "saint". */
const STREET_WORDS = new Set(["road", "rd", "street", "avenue", "ave", "lane", "trace", "crescent", "way", "highway", "hwy", "terrace", "close", "boulevard", "blvd", "drive", "dr"]);
/** A word before a name that makes it a landmark the listing is near, not where it is ("near Moka", "off Moka", "close to Moka"). */
const NEAR_WORDS = new Set(["near", "nearby", "off", "opposite", "behind", "beside", "from", "to", "by"]);

/** Each listing id's tags, from listing_places rows. */
export function tagsByListing(rows: readonly ListingPlaceRow[]): Map<string, PlaceTag[]> {
  const out = new Map<string, PlaceTag[]>();
  for (const r of rows) {
    const k = String(r.property_id);
    const list = out.get(k) ?? [];
    list.push({ placeId: r.place_id, relation: r.relation, isPrimary: !!r.is_primary });
    out.set(k, list);
  }
  return out;
}

export type PlaceAreaRelation =
  | { kind: "exact"; place: PlaceRow }
  | { kind: "parent-tag"; place: PlaceRow; via: PlaceRow }
  | { kind: "inside"; place: PlaceRow; via: PlaceRow }
  | { kind: "region"; region: Region }
  | { kind: "outside" }
  | { kind: "never"; why: "other-island" | "international" | "other-region" };

const islandOfUmbrella = (slug: string | undefined) => (slug === "tobago" ? "Tobago" : slug === "international" ? "International" : slug ? "Trinidad" : null);

/** How a listing's tags relate to the asked area text, or null when the list can't say (untagged listing, unknown ask). */
export function placeAreaRelation(dir: PlaceDirectory, askArea: string, l: Pick<Listing, "placeTags">): PlaceAreaRelation | null {
  const tags = (l.placeTags ?? []).filter((t) => dir.get(t.placeId));
  if (!tags.length) return null;
  const ask = dir.resolve(askArea);
  if (!ask) return null;
  const exact = tags.filter((t) => t.relation === "exact").map((t) => dir.get(t.placeId)!);
  const umbrellas = new Set(tags.map((t) => dir.umbrellaOf(dir.get(t.placeId)!)?.slug).filter(Boolean) as string[]);
  const askUmbrella = dir.umbrellaOf(ask)?.slug;
  if (ask.kind === "umbrella") {
    if (umbrellas.has(ask.slug)) return { kind: "region", region: dir.regionOf(ask)! };
    return { kind: "never", why: ask.slug === "international" || umbrellas.has("international") ? "international" : "other-region" };
  }
  if (askUmbrella === "international" || umbrellas.has("international")) {
    if (!umbrellas.has(askUmbrella ?? "")) return { kind: "never", why: "international" };
  }
  const askIsland = islandOfUmbrella(askUmbrella);
  if (askIsland && ![...umbrellas].some((u) => islandOfUmbrella(u) === askIsland)) return { kind: "never", why: "other-island" };
  const hit = exact.find((p) => p.id === ask.id);
  if (hit) return { kind: "exact", place: ask };
  // The asked place is a parent of the listing's place (Maraval ask, Moka listing): the listing carries it as a parent tag.
  const viaChild = exact.find((p) => dir.ancestors(p).some((a) => a.id === ask.id));
  if (viaChild || tags.some((t) => t.relation === "parent" && t.placeId === ask.id)) return { kind: "parent-tag", place: ask, via: viaChild ?? ask };
  // The asked place sits inside the listing's place (Moka ask, Maraval-only listing): nearby, not the same.
  const askParents = dir.ancestors(ask);
  const container = exact.find((p) => askParents.some((a) => a.id === p.id));
  if (container) return { kind: "inside", place: ask, via: container };
  return { kind: "outside" };
}

/** The Desk area name a tagged listing is shown and matched under when the flag is on: its primary place, else its first exact tag. */
export function primaryPlaceName(dir: PlaceDirectory, tags: readonly PlaceTag[] | undefined): string | null {
  if (!tags?.length) return null;
  const t = tags.find((x) => x.isPrimary) ?? tags.find((x) => x.relation === "exact");
  return t ? (dir.get(t.placeId)?.name ?? null) : null;
}

/**
 * The asked place, when the listing's title or address names it (and where). Only a specific place counts, never an umbrella. null
 * when the ask is not a place on the list or neither the title nor the address names it. Pure.
 */
export function namedInListing(dir: PlaceDirectory, askArea: string, l: Pick<Listing, "title" | "address">): { place: PlaceRow; where: "title" | "address" } | null {
  const ask = dir.resolve(askArea);
  if (!ask || ask.kind !== "place") return null;
  if (dir.namedIn(ask, l.title)) return { place: ask, where: "title" };
  if (dir.namedIn(ask, l.address)) return { place: ask, where: "address" };
  return null;
}

// WARNING: flipping this changes which Auto-Match pairs exist. Run the alert dry run first (--snapshot before, --diff after): docs/1on1-realtors.md, "Before a flag flip or bulk re-tag".
/** DESK_CONTROLLED_PLACES=1 (or true / on) turns place-tag matching on. Default off: the Desk matches exactly as before. */
export function placesEnabled(env: Record<string, string | undefined>): boolean {
  return /^(1|true|on|yes)$/i.test((env.DESK_CONTROLLED_PLACES ?? "").trim());
}

/** Same key the region list uses, for comparing a region name a listing carries. */
export const regionKey = areaKey;
