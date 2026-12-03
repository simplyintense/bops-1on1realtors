/**
 * Ported from the CRM (simplyintense/realtyf1on1inalsite, PR #60): src/lib/listingTaxonomy.ts (UMBRELLA_NAMES, PlaceRow, AliasRow,
 * normPlace, PlaceIndex, resolveSearchPlaceIds) and src/lib/placeSearch.ts (umbrellaName). The ported code is kept as the CRM has
 * it, byte for byte (only the CRM's type-ahead method, search(), is left out: the Desk does not use it). Keep it in step with the CRM.
 *
 * The Desk additions at the end are the Desk's own rules, because a Desk row carries free text and no place tags: placesNamedBy,
 * valueInPlace and buildPlaceLocationOptions (the CRM's option builder, counting stored values instead of listings).
 *
 * Portable: no node:*, no next, no bare process.
 */

export const UMBRELLA_NAMES: Record<string, string> = {
  central: "Central",
  "north-east": "North East",
  "north-west": "North West",
  "south-east": "South East",
  "south-west": "South West",
  tobago: "Tobago",
  international: "International",
};

export interface PlaceRow {
  id: string;
  slug: string;
  name: string;
  kind: "umbrella" | "place";
  umbrella_slug: string;
  parent_id: string | null;
  active?: boolean;
}
export interface AliasRow {
  place_id: string;
  alias_norm: string;
}

/** Lower-case ascii words; St./Saint -> saint, Mt./Mount -> mount, apostrophes dropped. Same rule as place_aliases.alias_norm. */
export function normPlace(s: string | null | undefined): string {
  let t = (s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  t = t.replace(/['’`]/g, "");
  t = t.replace(/\b(st|saint)\b\.?/g, "saint").replace(/\b(mt|mount)\b\.?/g, "mount");
  t = t.replace(/&/g, " and ");
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

export class PlaceIndex {
  readonly byId = new Map<string, PlaceRow>();
  readonly bySlug = new Map<string, PlaceRow>();
  private readonly byNorm = new Map<string, string>();
  private readonly norms: string[];
  private readonly parents = new Set<string>();
  private readonly childrenByParent = new Map<string, PlaceRow[]>();

  constructor(places: readonly PlaceRow[], aliases: readonly AliasRow[]) {
    for (const p of places) {
      this.byId.set(p.id, p);
      this.bySlug.set(p.slug, p);
    }
    for (const a of aliases) if (this.byId.has(a.place_id) && !this.byNorm.has(a.alias_norm)) this.byNorm.set(a.alias_norm, a.place_id);
    for (const p of places) {
      const n = normPlace(p.name);
      if (n && !this.byNorm.has(n)) this.byNorm.set(n, p.id);
    }
    for (const p of places) if (p.parent_id) {
      this.parents.add(p.parent_id);
      const siblings = this.childrenByParent.get(p.parent_id);
      if (siblings) siblings.push(p);
      else this.childrenByParent.set(p.parent_id, [p]);
    }
    this.norms = [...this.byNorm.keys()].sort((a, b) => b.length - a.length);
  }

  get(id: string | null | undefined): PlaceRow | undefined {
    return id ? this.byId.get(id) : undefined;
  }

  /** Exact lookup of a whole value ("St. James" -> St. James). */
  resolve(value: string | null | undefined): PlaceRow | undefined {
    const id = this.byNorm.get(normPlace(value));
    return id ? this.byId.get(id) : undefined;
  }

  /**
   * Places named anywhere in free text, longest name first, as whole words. A shorter name inside a longer hit is
   * skipped ("Westmoorings By The Sea" does not also give Westmoorings). Umbrellas are only returned for an exact whole value.
   */
  findIn(text: string | null | undefined): PlaceRow[] {
    const t = ` ${normPlace(text)} `;
    if (!t.trim()) return [];
    const used: string[] = [];
    const out: PlaceRow[] = [];
    for (const n of this.norms) {
      if (n.length < 4 && n !== "pos") continue;
      if (!t.includes(` ${n} `)) continue;
      if (used.some((u) => u.includes(n))) continue;
      const p = this.byId.get(this.byNorm.get(n)!);
      if (!p || p.kind === "umbrella") continue;
      used.push(n);
      if (!out.some((x) => x.id === p.id)) out.push(p);
    }
    return out;
  }

  /** Parents of a place up to (not including) its umbrella, nearest first. */
  ancestors(p: PlaceRow): PlaceRow[] {
    const out: PlaceRow[] = [];
    let cur = this.get(p.parent_id);
    const seen = new Set<string>([p.id]);
    while (cur && !seen.has(cur.id) && cur.kind !== "umbrella") {
      out.push(cur);
      seen.add(cur.id);
      cur = this.get(cur.parent_id);
    }
    return out;
  }

  /** True when another place sits under this one (Maraval has Moka under it). */
  hasChildren(p: PlaceRow): boolean {
    return this.parents.has(p.id);
  }

  umbrellaOf(p: PlaceRow): PlaceRow | undefined {
    return p.kind === "umbrella" ? p : this.bySlug.get(p.umbrella_slug);
  }

  /** Places that sit under this one via parent_id, breadth-first. */
  descendants(p: PlaceRow): PlaceRow[] {
    const out: PlaceRow[] = [];
    const queue = [...(this.childrenByParent.get(p.id) ?? [])];
    const seen = new Set<string>([p.id]);
    while (queue.length) {
      const cur = queue.shift()!;
      if (seen.has(cur.id)) continue;
      seen.add(cur.id);
      out.push(cur);
      queue.push(...(this.childrenByParent.get(cur.id) ?? []));
    }
    return out;
  }

  /** Places whose umbrella_slug is this umbrella (the umbrella itself is not included). Tobago is this case. */
  umbrellaMembers(p: PlaceRow): PlaceRow[] {
    if (p.kind !== "umbrella") return [];
    return [...this.byId.values()].filter((row) => row.kind !== "umbrella" && row.umbrella_slug === p.slug);
  }

  /**
   * The place plus every place a location search should include: parent_id descendants, and, when this is an
   * umbrella, every member of that umbrella.
   */
  searchScope(p: PlaceRow): PlaceRow[] {
    const out: PlaceRow[] = [p];
    const seen = new Set<string>([p.id]);
    const add = (rows: PlaceRow[]) => {
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        out.push(row);
      }
    };
    if (p.kind === "umbrella") add(this.umbrellaMembers(p));
    add(this.descendants(p));
    return out;
  }
}

/** Place ids for a location search, or null when the name is not on the list (caller should fall back). */
export function resolveSearchPlaceIds(index: PlaceIndex, value: string | null | undefined): string[] | null {
  const place = index.resolve(value);
  if (!place) return null;
  return index.searchScope(place).map((row) => row.id);
}

export function umbrellaName(place: PlaceRow): string {
  return UMBRELLA_NAMES[place.umbrella_slug] ?? place.name;
}

/* ---------------------------------------------------------------- Desk additions (not in the CRM) */

const sortRegions = (a: string, b: string) => {
  if (a.toUpperCase() === "INTERNATIONAL") return 1;
  if (b.toUpperCase() === "INTERNATIONAL") return -1;
  return a.localeCompare(b);
};

/** Each index's answer per stored text, so a page or search reads each distinct value once (an index lives as long as its place list). */
const namedCache = new WeakMap<PlaceIndex, Map<string, PlaceRow[]>>();

/**
 * The places a stored text value (a row's area, development or match area) names: the exact whole value first, then every place
 * PlaceIndex.findIn finds in it. findIn skips umbrellas, so an umbrella is named only by an exact whole value. Empty when the text
 * names no place: that value is untagged, and it matches by its text (valueInPlace).
 */
export function placesNamedBy(index: PlaceIndex, value: string | null | undefined): PlaceRow[] {
  const key = value ?? "";
  let seen = namedCache.get(index);
  if (!seen) namedCache.set(index, (seen = new Map()));
  const hit = seen.get(key);
  if (hit) return hit;
  const out: PlaceRow[] = [];
  const exact = index.resolve(value);
  if (exact) out.push(exact);
  for (const p of index.findIn(value)) if (!out.some((x) => x.id === p.id)) out.push(p);
  seen.set(key, out);
  return out;
}

/** A stored value's text as normalized whole words, padded so a word match is " word " (see inScope). */
const wordsOf = (value: string): string => ` ${normPlace(value)} `;

/**
 * The rule itself, on a value already read: `words` is wordsOf(value), `needle` is normPlace(asked). A tagged value (named places
 * non-empty) matches when one of those places is in the scope, and never by text. An untagged value matches when the asked text is
 * in it as whole words, so " pos " is not in " exposure hill ". An empty needle matches nothing.
 */
function inScope(named: readonly PlaceRow[], words: string, scope: ReadonlySet<string>, needle: string): boolean {
  if (named.length) return named.some((p) => scope.has(p.id));
  return !!needle && words.includes(` ${needle} `);
}

/**
 * Whether one stored value matches a place's scope. A tagged value (it names places) matches when one of those places is in the
 * scope, and never by text. An untagged value matches when the asked text is in it as whole words, on normPlace of both sides:
 * " pos " is not in " exposure hill ", so a short ask does not match inside a longer word.
 */
export function valueInPlace(named: readonly PlaceRow[], value: string, scope: ReadonlySet<string>, asked: string): boolean {
  return inScope(named, wordsOf(value), scope, normPlace(asked));
}

/** One dropdown option: the value the input takes (the place name) and the label shown. */
export interface PlaceOption {
  value: string;
  label: string;
  kind: "umbrella" | "hub" | "neighbourhood";
}

/**
 * The CRM's buildPlaceLocationOptions, for the Desk: the options for one tab, from the place list and the tab's distinct stored values.
 * A place is listed only when at least one stored value is in its scope (by the same rule as the search, with the place's name as the
 * asked text). Order: umbrellas, then hubs (a place with no parent, or with places under it), then neighbourhoods (a place with a
 * parent). A place that is both a hub and a neighbourhood is listed twice, with each label, as the CRM's lists do.
 * Labels: "Name" (umbrella), "Name, Region" (hub), "Name, Parent, Region" (neighbourhood). Region is umbrellaName.
 */
export function buildPlaceLocationOptions(index: PlaceIndex, values: readonly string[]): PlaceOption[] {
  const places = [...index.byId.values()].filter((p) => p.active !== false);
  const distinct = [...new Set(values)];
  const named = new Map(distinct.map((v) => [v, placesNamedBy(index, v)] as const));
  const words = new Map(distinct.map((v) => [v, wordsOf(v)] as const));
  const countOf = (place: PlaceRow): number => {
    const scope = new Set(index.searchScope(place).map((row) => row.id));
    const needle = normPlace(place.name);
    return distinct.filter((v) => inScope(named.get(v) ?? [], words.get(v) ?? "", scope, needle)).length;
  };

  const umbrellas: PlaceOption[] = places
    .filter((p) => p.kind === "umbrella" && countOf(p) > 0)
    .map((p) => ({ value: p.name, label: umbrellaName(p), kind: "umbrella" as const }))
    .sort((a, b) => sortRegions(a.label, b.label));

  const hubs: PlaceOption[] = [];
  const neighbourhoods: PlaceOption[] = [];
  const seenHub = new Set<string>();
  const seenNeighbourhood = new Set<string>();
  for (const place of places.filter((p) => p.kind === "place").sort((a, b) => a.name.localeCompare(b.name))) {
    if (countOf(place) === 0) continue;
    const region = umbrellaName(place);
    if (!place.parent_id || index.hasChildren(place)) {
      const key = `${place.name}|${region}`;
      if (!seenHub.has(key)) {
        seenHub.add(key);
        hubs.push({ value: place.name, label: `${place.name}, ${region}`, kind: "hub" });
      }
    }
    if (place.parent_id) {
      const parent = index.ancestors(place)[0];
      if (!parent) continue;
      const key = `${place.name}|${parent.name}|${region}`;
      if (!seenNeighbourhood.has(key)) {
        seenNeighbourhood.add(key);
        neighbourhoods.push({ value: place.name, label: `${place.name}, ${parent.name}, ${region}`, kind: "neighbourhood" });
      }
    }
  }
  return [...umbrellas, ...hubs, ...neighbourhoods];
}
