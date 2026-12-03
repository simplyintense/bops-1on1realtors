/**
 * Floor area and lot size from a message or a CRM field, as canonical square feet.
 *
 * Plain rules, no AI, like the rest of the parser (extract.ts): every value can be traced to the words it came from.
 * Units read: sq ft (sq. ft, sqft, sf, square feet, ft²), sq m (sqm, m², square metres), acres, hectares and perches.
 * A bare acres, hectares or perches figure is a lot. A sq ft or sq m figure is a lot when the words next to it say land, lot,
 * plot, site or yard, and a floor area when they say floor, building, house, interior or living space; with no such words it is
 * a lot for a land post and a floor area for anything else.
 *
 * A size is a range of canonical square feet, `{ min, max }`, either end possibly null: "1 acre" is a stated size (min 43,560, max
 * null; a request reads it as a minimum), "up to 2 acres" is a maximum, "1-2 acres" is both. Prices, phone numbers and bare
 * numbers are never read as sizes: a number counts only with a unit straight after it. "Lots" (the T&T 5,000 sq ft unit) are
 * deliberately not converted. Portable: no node:*, no next, no bare process.
 */

export const SQFT_PER_ACRE = 43_560;
/** A perch (square rod or pole): 160 to the acre. */
export const SQFT_PER_PERCH = SQFT_PER_ACRE / 160;
export const SQFT_PER_SQM = 10.763910416709722;
export const SQFT_PER_HECTARE = 10_000 * SQFT_PER_SQM;

export type Size = { min: number | null; max: number | null };
export type SizeFacts = { floor: Size | null; lot: Size | null };
export type SizeUnit = "sqft" | "sqm" | "acre" | "hectare" | "perch";

/** Sanity bounds in canonical sq ft: anything outside is a typo or not a size. */
const FLOOR_BOUNDS: readonly [number, number] = [150, 250_000];
const LOT_BOUNDS: readonly [number, number] = [400, 500_000_000];

const FACTOR: Record<SizeUnit, number> = { sqft: 1, sqm: SQFT_PER_SQM, acre: SQFT_PER_ACRE, hectare: SQFT_PER_HECTARE, perch: SQFT_PER_PERCH };

export const sqftOf = (value: number, unit: SizeUnit): number => Math.round(value * FACTOR[unit]);

/* ---------------- units and numbers ---------------- */

const UNIT_SQFT = String.raw`(?:sq(?:uare)?\.?\s*(?:ft|feet|foot|f)\b\.?|sqft\b\.?|sf\b\.?|s\.f\.?(?![a-z])|ft[²2](?!\d))`;
const UNIT_SQM = String.raw`(?:sq(?:uare)?\.?\s*(?:m|mt|mtr|mtrs|meters?|metres?)\b\.?|sqm\b|m[²2](?!\d)|m\^2)`;
/**
 * "ac" is an acre only straight after a figure ("0.5 ac"): elsewhere it is air conditioning ("fully ac", "A/C"). It is refused when
 * the next words are about cooling or rooms ("2 ac units", "3 AC Bedrooms" = three air-conditioned bedrooms) or a slash follows ("1 ac/ fan").
 */
const UNIT_AC = String.raw`ac\b\.?(?!\s*(?:/|units?\b|systems?\b|splits?\b|rooms?\b|throughout\b|bed(?:room)?s?\b|bath(?:room)?s?\b|bdrms?\b|brs?\b|bd\b|installed\b|fans?\b|in\s+(?:the\s+|all\s+|each\s+)?(?:bed|bath|master|living|rooms?|all|every)))`;
const UNIT_ACRE = String.raw`(?:acres?\b|acreage\b|${UNIT_AC})`;
const UNIT_HECTARE = String.raw`(?:hectares?\b|hect\.)`;
const UNIT_PERCH = String.raw`(?:perch(?:es)?\b)`;
const UNIT = `(?:(?<sqft>${UNIT_SQFT})|(?<sqm>${UNIT_SQM})|(?<acre>${UNIT_ACRE})|(?<hectare>${UNIT_HECTARE})|(?<perch>${UNIT_PERCH}))`;
const UNIT_B = UNIT.replace(/\?<(\w+)>/g, "?<$1_b>");
const UNIT_A = UNIT.replace(/\?<(\w+)>/g, "?<$1_a>");

const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, an: 1, a: 1, half: 0.5, quarter: 0.25 };
/** A figure: 1,200 / 1200 / 2.5 / 1/2 / 1 1/2, or a small word (one acre, half an acre, a quarter acre). */
const NUM = String.raw`(?:\d[\d,]*(?:\.\d+)?(?:\s+\d+\s*/\s*\d+)?|\d+\s*/\s*\d+|\.\d+|(?:half|quarter|three\s+quarters?|one|two|three|four|five|six|seven|eight|nine|ten|an?)(?:\s+and\s+(?:a\s+)?(?:half|quarter))?(?:\s+(?:of\s+)?an?)?)`;
const NUM_A = `(?<![\\w,.])(?<a>${NUM})`;
const NUM_B = `(?<b>${NUM})`;
const NUM_ONE = `(?<![\\w,.])(?<n>${NUM})`;

/** "A unit? to B unit": the range form. Single: "A unit". */
const RANGE = new RegExp(`${NUM_A}\\s*(?:${UNIT_A})?\\s*(?<sep>-|–|—|to|and)\\s*${NUM_B}\\s*${UNIT_B}`, "gi");
const SINGLE = new RegExp(`${NUM_ONE}\\s*${UNIT}`, "gi");

function numberOf(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/,/g, "");
  if (!s) return null;
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (mixed) return Number(mixed[2]) / Number(mixed[3]) > 0 ? Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]) : null;
  const frac = /^(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (frac) return Number(frac[2]) > 0 ? Number(frac[1]) / Number(frac[2]) : null;
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) return Number(s);
  const words = s.replace(/\s+/g, " ");
  const threeQ = /^three quarters?$/.test(words);
  if (threeQ) return 0.75;
  const andHalf = /^(\w+) and (?:a )?(half|quarter)(?: (?:of )?an?)?$/.exec(words);
  if (andHalf && WORD_NUM[andHalf[1]] !== undefined) return WORD_NUM[andHalf[1]] + WORD_NUM[andHalf[2]];
  const single = /^(half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|an?)(?: (?:of )?an?)?$/.exec(words);
  if (single) return WORD_NUM[single[1]] ?? null;
  return null;
}

/** A word figure ("a quarter", "half an", "two") reads as a size only against acres, hectares or perches: "a sf" or "two sq m" is chatter. */
const isWordNum = (raw: string) => /[a-z]/i.test(raw);
/** Units that mean a lot by themselves. */
const LOT_UNITS: ReadonlySet<SizeUnit> = new Set<SizeUnit>(["acre", "hectare", "perch"]);

/* ---------------- one quantity ---------------- */

type Quantity = { unit: SizeUnit; start: number; end: number; size: Size };

function unitOf(g: Record<string, string | undefined>, suffix: "" | "_a" | "_b"): SizeUnit | null {
  for (const u of ["sqft", "sqm", "acre", "hectare", "perch"] as const) if (g[`${u}${suffix}`] !== undefined) return u;
  return null;
}

/** True when the figure at `start` is part of a price, a phone number or another longer figure, so it is not a size. */
function notAFigure(text: string, start: number, raw: string): boolean {
  const before = text.slice(Math.max(0, start - 24), start);
  if (/\d$/.test(before) || /[\d][-.()+]\s?$/.test(before) || /\d\s?[-.]$/.test(before)) return true;
  // The tail of a phone number written with spaces ("868 555 2000").
  if (/\d{3}[\s.-]\d{3}[\s.-]$/.test(before)) return true;
  if (/(?:\$|\b(?:tt|us|ttd|usd)\s*\$?)\s*$/i.test(before)) return true;
  if (/^\d[\d,]*$/.test(raw.trim()) && raw.replace(/[^\d]/g, "").length >= 8) return true;
  return false;
}

function boundsOk(kind: "floor" | "lot", sqft: number): boolean {
  const [lo, hi] = kind === "floor" ? FLOOR_BOUNDS : LOT_BOUNDS;
  return sqft >= lo && sqft <= hi;
}

/** Every quantity in the text: a number (or range of numbers) with a unit straight after it. */
function quantities(text: string): Quantity[] {
  const out: Quantity[] = [];
  const taken: [number, number][] = [];
  const overlaps = (s: number, e: number) => taken.some(([a, b]) => s < b && e > a);
  for (const m of text.matchAll(RANGE)) {
    const g = m.groups ?? {};
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const sep = (g.sep ?? "").toLowerCase();
    if (sep === "and" && !/\bbetween\s+$/i.test(text.slice(Math.max(0, start - 14), start))) continue;
    const unitB = unitOf(g, "_b");
    const unitA = unitOf(g, "_a");
    if (!unitB) continue;
    // Both ends in one unit ("5,000 sq ft - 1 acre" is not a range); a bare first figure takes the second's unit.
    if (unitA && unitA !== unitB) continue;
    if ((isWordNum(g.a ?? "") || isWordNum(g.b ?? "")) && !LOT_UNITS.has(unitB)) continue;
    if (notAFigure(text, start, g.a ?? "")) continue;
    const a = numberOf(g.a ?? "");
    const b = numberOf(g.b ?? "");
    if (a == null || b == null || a <= 0 || b <= 0) continue;
    // "Lot 5 - 1 acre" is a lot number, not a range: written ascending, and the far end within 25 times the near one.
    if (!unitA && (a >= b || b > a * 25)) continue;
    const lo = sqftOf(Math.min(a, b), unitB);
    const hi = sqftOf(Math.max(a, b), unitB);
    out.push({ unit: unitB, start, end, size: { min: lo, max: hi } });
    taken.push([start, end]);
  }
  for (const m of text.matchAll(SINGLE)) {
    const g = m.groups ?? {};
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    const unit = unitOf(g, "");
    if (!unit) continue;
    const raw = g.n ?? "";
    if (isWordNum(raw) && !LOT_UNITS.has(unit)) continue;
    if (notAFigure(text, start, raw)) continue;
    // "sf" next to a small figure is "semi-furnished", not an area (the figure is checked against the bounds below as well).
    const n = numberOf(raw);
    if (n == null || n <= 0) continue;
    out.push({ unit, start, end, size: { min: sqftOf(n, unit), max: null } });
  }
  return out.sort((x, y) => x.start - y.start);
}

/* ---------------- floor or lot ---------------- */

/** Phrases that mean a lot even though they hold a floor word ("building lot", "house lot"). */
const LOT_PHRASE = /\b(?:building|house|residential|commercial|industrial|agricultural|corner|vacant|empty|flat|level|hillside)\s+(?:lots?|land|plots?|parcels?)\b/gi;
const LOT_WORDS = /\b(?:lots?|land|lands|plots?|parcels?|sites?|yards?|backyard|acreage|compound|lotword)\b/gi;
const FLOOR_WORDS = /\b(?:floors?|floor\s?area|building|bldg|interior|interiors|internal|living|built|built-?up|house|home|apartment|apt|condo|unit|townhouse|villa|office|offices|warehouse|showroom|retail|space|gla|gross|constructed|construction|indoor|inside|under\s+roof)\b/gi;

type Cue = { kind: "floor" | "lot"; dist: number };

function cueScan(chunk: string, edge: "left" | "right"): Cue[] {
  const cues: Cue[] = [];
  for (const [re, kind] of [[LOT_WORDS, "lot"], [FLOOR_WORDS, "floor"]] as const) {
    for (const m of chunk.matchAll(re)) {
      const at = m.index ?? 0;
      const dist = edge === "right" ? at : chunk.length - (at + m[0].length);
      cues.push({ kind, dist });
    }
  }
  return cues;
}

/**
 * Whether a sq ft or sq m figure is a floor area or a lot: the nearest lot or floor word in the same line and clause, a word
 * right after the unit beating one right before the figure at the same distance; null when the words say neither.
 */
function kindFromWords(text: string, q: Quantity, prev: Quantity | undefined, next: Quantity | undefined): "floor" | "lot" | null {
  // The windows are cut from the original text; a lot phrase ("building lot") is swapped inside each chunk.
  const leftFrom = Math.max(prev ? prev.end : 0, q.start - 44);
  const rightTo = Math.min(next ? next.start : text.length, q.end + 34);
  const clause = (s: string, side: "left" | "right") => {
    const swapped = s.replace(LOT_PHRASE, " lotword ");
    const line = side === "left" ? swapped.split(/\n/).pop() ?? "" : swapped.split(/\n/)[0] ?? "";
    // The left window stops at the last sentence break; the right at the first (a decimal point or a unit's dot is not one).
    const parts = line.split(/(?<![\d])[.!?;](?=\s|$)/);
    return side === "left" ? parts[parts.length - 1] ?? "" : parts[0] ?? "";
  };
  const left = clause(text.slice(leftFrom, q.start), "left");
  // A unit that took the full stop of the sentence ("25,000 sq ft. House: ...") ends the clause; "sq. ft. available" goes on.
  const sentenceEnd = text[q.end - 1] === "." && /^\s+[A-Z]/.test(text.slice(q.end));
  // A figure that took the full stop and is followed by its own label ("- 21,000 sqft. Land", "- 1,500 sq ft. Living space") is labelled by it.
  if (sentenceEnd) {
    const label = /^\s+(land|lots?|plots?|parcel|living|floor|interior|building)\b(?!\s+(?:is|are|has|have|for|available|can|with|in|near|and)\b)/i.exec(text.slice(q.end));
    if (label) return /^(?:land|lots?|plots?|parcel)$/i.test(label[1]) ? "lot" : "floor";
  }
  const right = sentenceEnd ? "" : clause(text.slice(q.end, rightTo), "right");
  const cues = [...cueScan(left, "left").map((c) => ({ ...c, side: 0 })), ...cueScan(right, "right").map((c) => ({ ...c, side: 1 }))];
  if (!cues.length) return null;
  cues.sort((a, b) => a.dist - b.dist || b.side - a.side);
  return cues[0].kind;
}

/* ---------------- min and max wording ---------------- */

const MIN_BEFORE = /(?:\b(?:min(?:imum)?|at\s+least|no\s+(?:less|smaller|lower)\s+than|not\s+(?:less|smaller|lower)\s+than|over|above|more\s+than|bigger\s+than|larger\s+than|greater\s+than|upwards?\s+of|from)\b)[^\d\n]{0,8}$/i;
const MAX_BEFORE = /(?:\b(?:max(?:imum)?|up\s*to|under|below|less\s+than|smaller\s+than|no\s+(?:more|bigger|larger)\s+than|not\s+(?:more|bigger|larger)\s+than|at\s+most|within)\b)[^\d\n]{0,8}$/i;
const MIN_AFTER = /^\s*(?:\+|(?:or|and)\s+(?:more|above|up|bigger|larger|over|greater)\b|min(?:imum)?\b|plus\b|minimum\b)/i;
const MAX_AFTER = /^\s*(?:(?:or|and)\s+(?:less|under|below|smaller)\b|max(?:imum)?\b)/i;

function withBound(text: string, q: Quantity): Size {
  if (q.size.max !== null) return q.size; // a range says both ends itself
  const before = text.slice(Math.max(0, q.start - 24), q.start);
  const after = text.slice(q.end, q.end + 24);
  const value = q.size.min as number;
  if (MAX_BEFORE.test(before) || MAX_AFTER.test(after)) return { min: null, max: value };
  if (MIN_BEFORE.test(before) || MIN_AFTER.test(after)) return { min: value, max: null };
  return { min: value, max: null };
}

/* ---------------- the entry points ---------------- */

/**
 * The floor area and lot size a message states. `type` is the post's kind of place when known ("land" makes an unlabelled sq ft
 * figure a lot). One figure per kind: a kind stated with different figures names several things, so it is null here (no guess about
 * which is meant; see findSizesDetailed). Null too when the text has none.
 */
export function findSizes(raw: string | null | undefined, o: { type?: string | null } = {}): SizeFacts {
  const { floor, lot, ambiguous } = findSizesDetailed(raw, o);
  return { floor: ambiguous.floor ? null : floor, lot: ambiguous.lot ? null : lot };
}

/**
 * The first figure of each kind, and whether a kind was stated more than once with different figures ("Unit 15: 906 sq ft ... Unit 16:
 * 900 sq ft", "plot 7: 10,023 sq ft, plot 30A: 24,208 sq ft"). Such a text names several things, so the first figure is a guess about
 * which one is meant: findSizes gives no size for an ambiguous kind, and every caller that writes a size (a post's stored floor or lot,
 * a CRM field) must do the same.
 */
export function findSizesDetailed(raw: string | null | undefined, o: { type?: string | null } = {}): SizeFacts & { ambiguous: { floor: boolean; lot: boolean } } {
  const text = (raw ?? "").replace(/[\u00a0\u202f]/g, " ");
  const found: SizeFacts & { ambiguous: { floor: boolean; lot: boolean } } = { floor: null, lot: null, ambiguous: { floor: false, lot: false } };
  if (!text.trim()) return found;
  const qs = quantities(text);
  const kinds = qs.map((q, i) => (LOT_UNITS.has(q.unit) ? ("lot" as const) : kindFromWords(text, q, qs[i - 1], qs[i + 1])));
  // An unlabelled figure beside a labelled lot is the floor; beside nothing, it follows the kind of place.
  const hasLot = kinds.includes("lot");
  const land = /\bland\b|\blots?\b/i.test(o.type ?? "");
  qs.forEach((q, i) => {
    const kind = kinds[i] ?? (hasLot ? "floor" : land ? "lot" : "floor");
    const size = withBound(text, q);
    const v = size.min ?? size.max;
    if (v == null || !boundsOk(kind, v) || (size.max != null && !boundsOk(kind, size.max))) return;
    const first = found[kind];
    if (first === null) found[kind] = size;
    else if (Math.abs((first.min ?? first.max ?? 0) - v) > 0.03 * v) found.ambiguous[kind] = true;
  });
  return found;
}

/**
 * The first size in a CRM field that is a size by definition (properties.lot_size, properties.square_feet): any unit, and for a
 * bare number only when `bareUnit` says what it is. Null for text with no readable size.
 */
export function sizeOfField(raw: string | number | null | undefined, bareUnit: SizeUnit | null = null): Size | null {
  if (raw == null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 && bareUnit ? { min: sqftOf(raw, bareUnit), max: null } : null;
  const text = raw.replace(/[\u00a0\u202f]/g, " ").trim();
  if (!text) return null;
  const q = quantities(text)[0];
  if (q) {
    const size = withBound(text, q);
    return size.min !== null || size.max !== null ? size : null;
  }
  if (bareUnit && /^\d[\d,]*(?:\.\d+)?$/.test(text)) {
    const n = Number(text.replace(/,/g, ""));
    return n > 0 ? { min: sqftOf(n, bareUnit), max: null } : null;
  }
  return null;
}

/** A CRM listing's lot in sq ft: the structured value and unit first, else the old free text (lot_size). Null when it gives none. */
export function lotSqftOfListing(row: { lot_size_value?: unknown; lot_size_unit?: unknown; lot_size?: unknown }): number | null {
  const value = typeof row.lot_size_value === "number" ? row.lot_size_value : typeof row.lot_size_value === "string" && row.lot_size_value.trim() !== "" ? Number(row.lot_size_value) : NaN;
  const unit = row.lot_size_unit === "acres" ? "acre" : row.lot_size_unit === "sq_ft" ? "sqft" : null;
  if (Number.isFinite(value) && value > 0 && unit) return sqftOf(value, unit);
  const legacy = sizeOfField(typeof row.lot_size === "string" || typeof row.lot_size === "number" ? (row.lot_size as string | number) : null, null);
  const v = legacy?.min ?? legacy?.max ?? null;
  return v != null && boundsOk("lot", v) ? v : null;
}

/** A size as a short label for a reason line: "1 acre", "0.25 acre", "12,000 sq ft". */
export function sizeLabel(sqft: number): string {
  if (sqft >= SQFT_PER_ACRE * 0.5) {
    const acres = sqft / SQFT_PER_ACRE;
    const text = acres >= 10 ? String(Math.round(acres)) : String(Math.round(acres * 100) / 100);
    return `${text} ${Number(text) === 1 ? "acre" : "acres"}`;
  }
  return `${Math.round(sqft).toLocaleString("en-US")} sq ft`;
}

/** A size in square feet only, always: "24,000 sq ft" (a floor area reads in sq ft, where sizeLabel turns a big one into acres). */
export function sqftLabel(sqft: number): string {
  return `${Math.round(sqft).toLocaleString("en-US")} sq ft`;
}

/**
 * A size as a request words it, for a reason line: "1 acre or more" for a single figure (a minimum), "up to 2 acres" for a maximum
 * alone, "10,000 sq ft to 25,000 sq ft" for a range. `label` words one figure (sizeLabel for a lot, sqftLabel for a floor area).
 */
export function askedSizeLabel(asked: Size, label: (sqft: number) => string = sizeLabel): string {
  if (asked.min != null && asked.max != null && asked.max !== asked.min) return `${label(asked.min)} to ${label(asked.max)}`;
  if (asked.max != null && asked.min == null) return `up to ${label(asked.max)}`;
  return `${label((asked.min ?? asked.max) as number)}${asked.max == null ? " or more" : ""}`;
}
