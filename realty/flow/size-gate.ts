/**
 * Square footage as a firm check in Auto-Match, for rent and sale, whenever the request names a size.
 *
 * Office feedback (Wendy): "If someone wants about 20,000 sq ft of warehouse space, don't send 5,000 or 10,000 sq ft, or anything far
 * too big. If the client is flexible, 18,000 might work, or possibly 15,000 at the lower end. Have the agent confirm that flexibility
 * before sending. For warehouses, check the actual floor area available to the client. If the listing only gives the land area or the
 * floor area is unclear, hold it for verification."
 *
 * So a pair is one of five things: fits (sent as normal: at or above the asked size, a little under it down to the near-miss cutoff, or
 * bigger than it), held for the agent to confirm first (between the near-miss cutoff and 75% of the least asked), unknown (the listing's
 * size can't be compared: sent, with a score penalty), out (below 75% of the least asked, or bigger than a maximum the client stated, or more
 * than SIZE_NO_BUDGET_CAP times the least asked when no budget was given: dropped from every count and list), or no gate at all when the
 * request names no size. A bigger space is left out only in those two cases; otherwise the budget check still applies.
 * Nothing here sends or writes; the held pairs are kept out of every agent email by the alert paths (emailable), and shown on the desk
 * with a note. Staff-facing wording only. Portable: no node:*, no next.
 *
 * An unknown or unclear size (no floor area listed, only the land area, an unclear marker, a range, a dotted thousands figure, a lot not
 * listed) is never held: an otherwise good match is not oppressed by a missing figure. Its sentence starts "Size unconfirmed". It takes
 * SIZE_UNKNOWN_PENALTY points off a residential pair, which never drops it below FAIR (applySizeUnknownPenalty). A land or commercial pair
 * (landOrCommercialPair) takes SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL, also floored at FAIR (SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL), so it is
 * never dropped from the list because of a missing size. The penalty is kept on the pair's penalty so the feedback can't put it back, and
 * the pair is noted on the row (`sizeUnknown`). Only a STRONG pair is emailed with an unconfirmed size (sizeUnconfirmedMayBeEmailed).
 *
 * A flexible hold can be cleared by the agent's confirm (`flexConfirmed`: the client said they can go smaller), so that pair is sent
 * with a note. A confirm never clears a "use" hold (the kind of space, space-use.ts), and never brings back an out pair. The kind-of-space
 * check runs alongside the size check: a warehouse ask is not sent office space, and a use hold wins over any size penalty.
 *
 * An ambiguous size (a text that names several different figures for one kind, "Office 1: 240 sq ft, Office 4: 280 sq ft", see
 * findSizesDetailed) is stored as no size. On a request that means no size asked: no gate, the pair is scored as before. On a listing
 * it means no size listed, so the gate scores the match lower rather than guessing which figure is the listing's.
 */

import { askedSizeLabel, SQFT_PER_ACRE, sizeLabel, sizeOfField, sqftLabel, type Size } from "./size.ts";
import { categoryOfListing, categoryOfRequest } from "./live-match.ts";
import { askSpaceUse, spaceUseGate } from "./space-use.ts";
import { FAIR, type AutomatchAsk, type AutomatchPair } from "./automatch.ts";
import type { Listing } from "./source.ts";
import type { CrmClientDemand } from "../crm.ts";

/**
 * "About" the asked size: 5% is rounding only. The near-miss floor (nearMissFloor) is never above 95% of the least asked, so a figure at
 * 95% always fits; with the default near miss, "about 20,000" covers 19,000 and up.
 */
export const SIZE_ABOUT = 0.05;
/**
 * The flexible band: from 75% of the least asked up to the near-miss floor is HELD, not sent, until the agent confirms the client can
 * go smaller. Wendy's example: for 20,000 sq ft, 18,000 and 15,000 are the "might work" sizes. Below 75% (under 15,000 for 20,000) is
 * out: too small to be worth the client's time. Above the ask there is no size band: a bigger space is left out only past a stated
 * maximum, or past the no-budget cap (SIZE_NO_BUDGET_CAP).
 */
export const SIZE_FLEX = 0.25;
/** How far under the least asked a figure may be and still be a fit: `sqft` fixed, or `pct` of the least asked, whichever is larger. */
export type NearMiss = { sqft: number; pct: number };
/**
 * The near-miss allowance (default A: 200 sq ft fixed, no percentage; a pct of 0.1 would make it the larger of 200 sq ft and 10%). A figure a little under the least asked, down to nearMissFloor,
 * is sent as a fit with the sentence "is a little under the … asked". Staff-tunable; the dry run passes other values (the `nearMiss`
 * option of applySizeGate and sizeGate). Kept between 75% and 95% of the least asked whatever it is set to (nearMissFloor).
 */
export const SIZE_NEAR_MISS: NearMiss = { sqft: 200, pct: 0 };
/**
 * With no budget given, a known figure more than this many times the least asked is out ("is more than 3 times the … asked, and no
 * budget was given"). The guard against a huge space sent to a client who never said what they could pay. Only when the ask gives a least.
 */
export const SIZE_NO_BUDGET_CAP = 3;

/**
 * Points off a residential pair whose listing's size can't be compared: no floor area listed (or only its land area), an unclear or
 * range or dotted figure, or no lot listed for a lot ask. Staff-tunable. The pair is still matched and never drops below FAIR for this
 * penalty alone (applySizeUnknownPenalty), so a strong match can fall to FAIR but no lower.
 */
export const SIZE_UNKNOWN_PENALTY = 5;
/**
 * The same penalty for a land or commercial pair (landOrCommercialPair), where the size is the point of the search. Floored at FAIR
 * (SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL), so a missing size never drops the pair off the list.
 */
export const SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL = 15;
/**
 * The lowest score the land and commercial penalty may take a pair to, when it started at or above it. 50 is FAIR: the pair stays listed.
 * A strong match can fall to FAIR, but no lower because of this penalty. The value is a literal (not FAIR) so this file can load without
 * waiting on automatch.ts, which imports it. Set to null only if a drop below FAIR (and off the list) is wanted.
 */
export const SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL: number | null = 50;
/**
 * A KNOWN size clearly out of range (under 75% of the least asked, past a stated maximum, or past the no-budget cap: the "out" band). null: the pair is
 * dropped, exactly as before. A number: the pair is kept with that many points off and a note, instead of dropped. Staff-tunable.
 */
export const SIZE_OUT_PENALTY: number | null = null;
/**
 * Staff-only wording on the Desk card when the listing's size is the smallest unit or lot (sizeIsFrom). Never used in an agent
 * email or text.
 */
export const SIZE_IS_FROM_NOTE = "size is the smallest unit";

/**
 * A held pair's hold, covering the size check and the kind-of-space check (the field is still named sizeHold): "flex" (the agent
 * confirms the client can go smaller), "use" (check the kind of space first), or "review" (the post may cover several clients:
 * review-holds.ts, set by automatch.ts). A review hold is never confirmed through size-flex.
 */
export type SizeHold = { kind: "flex" | "use" | "review"; text: string };
/** The agent's confirm that the client can go smaller: who confirmed, and when (ISO). */
export type FlexConfirm = { by: string; at: string };
/** The tail of a flexible hold's sentence, which a confirm replaces with its own. */
const FLEX_TAIL = ": confirm the client can go smaller before sending";
export type SizeGate =
  | { verdict: "none" }
  | { verdict: "fits"; text: string }
  | { verdict: "held"; hold: SizeHold }
  | { verdict: "unknown"; text: string }
  | { verdict: "out"; text: string };

/** A size the ask actually names: a minimum or a maximum set. */
const namesSize = (s: Size | null | undefined): s is Size => !!s && (s.min != null || s.max != null);

/** A dot as a thousands separator: "10.000", "1.250.000". Read as 10 by sizeOfField, so it is checked first. */
const DOTTED_THOUSANDS = /\d{1,3}(\.\d{3})+(?!\d)/;
/** A range written in the text: "5000 to 6000", "5,000-6,000 sq ft", "5000 – 6000". */
const RANGE_TEXT = /\d\s*(?:-|–|—|to)\s*\d/i;

/**
 * Why a listing's squareFeet text can't be read as one figure: a range, or a dot used as a thousands separator. Null when it reads
 * as one figure (or is missing). Pure.
 */
export function squareFeetUnclear(raw: string | number | null | undefined): "range" | "dotted" | null {
  if (raw == null || typeof raw === "number" || !raw) return null;
  if (DOTTED_THOUSANDS.test(raw)) return "dotted";
  if (RANGE_TEXT.test(raw)) return "range";
  const size = sizeOfField(raw, "sqft");
  return size && size.min != null && size.max != null ? "range" : null;
}

/**
 * The figure a listing's squareFeet gives, canonical sq ft (min, else max), whatever it measures. Null when it is missing,
 * unparseable, not above zero, a range, or a dotted thousands figure (squareFeetUnclear).
 */
function squareFeetFigure(l: Pick<Listing, "squareFeet">): number | null {
  if (squareFeetUnclear(l.squareFeet) != null) return null;
  const size = sizeOfField(l.squareFeet ?? null, "sqft");
  const v = size?.min ?? size?.max ?? null;
  return v != null && v > 0 ? v : null;
}

/**
 * The floor area a listing shows, canonical sq ft: the squareFeet figure, but never a land figure. Null when the figure is missing or
 * unparseable, and when the CRM marks it as the land ("land") or as unclear ("unclear"), so the gate scores it as unknown rather
 * than guessing. Pure.
 */
export function listingFloorSqft(l: Pick<Listing, "squareFeet" | "sizeBasis">): number | null {
  if (l.sizeBasis === "land" || l.sizeBasis === "unclear") return null;
  return squareFeetFigure(l);
}

/**
 * The lowest figure that still fits, for a least asked `lo`: lo less the near-miss allowance (the larger of cfg.sqft and cfg.pct × lo).
 * The result is clamped to between 75% and 95% of lo: never above 95% (SIZE_ABOUT), so a figure at 95% always fits, and never below 75%
 * (SIZE_FLEX), the flex line. Default A: 800 for 1,000, 19,000 for 20,000. Pure.
 */
export function nearMissFloor(lo: number, cfg: NearMiss = SIZE_NEAR_MISS): number {
  const allowance = Math.max(cfg.sqft, cfg.pct * lo);
  const reach = Math.min(lo * (1 - SIZE_ABOUT), lo - allowance);
  return Math.max(lo * (1 - SIZE_FLEX), reach);
}

/**
 * Where a figure sits against what was asked. "fits" at or above the near-miss floor (nearMissFloor: 95% of the least asked by default,
 * or a little under it with cfg), and any figure at all when there is no least ("up to X"); "flex" from 75% up to that floor (held for
 * the agent to confirm); "under" below 75%. A bigger figure is always "fits" here: there is no band above the ask. The stated maximum and the
 * no-budget cap are checked by sizeGate (bandGate) before this band is read. When `from` is true (the
 * listing's size is the smallest unit or lot): a figure below the least is still "fits", never "flex" or "under". Pure.
 */
export function sizeBand(have: number, asked: Size, from = false, cfg: NearMiss = SIZE_NEAR_MISS): "fits" | "flex" | "under" {
  const lo = asked.min;
  if (from || lo == null) return "fits";
  if (have >= nearMissFloor(lo, cfg)) return "fits";
  if (have >= lo * (1 - SIZE_FLEX)) return "flex";
  return "under";
}

/**
 * A budget as the no-budget cap reads it: `undefined` means the caller did not say, so no cap; `null` or a figure of 0 or less is no
 * budget, so the cap applies; a positive figure is a budget, so no cap. Pure.
 */
const noBudgetGiven = (budget: number | null | undefined): boolean => budget !== undefined && (budget === null || budget <= 0);

/**
 * The band for one dimension (floor or lot), as a gate verdict. `word` is "floor area" or "lot" in the wording; `have` is the
 * listing's figure, and `asked` the ask's size. Three checks, in this order, on a known figure:
 *   1. a figure above a stated maximum (up to X, no more than X, the top of a range) is out;
 *   2. with no budget given, a figure more than SIZE_NO_BUDGET_CAP times the least asked is out (only when there is a least);
 *   3. the band: a figure a little under the least asked is a fit with its own sentence; under 75% is out; between is held.
 * A figure above the least with no maximum is a plain fit. Pure.
 */
function bandGate(have: number, asked: Size, word: "floor area" | "lot", from = false, cfg: NearMiss = SIZE_NEAR_MISS, budget?: number | null): SizeGate {
  // A floor area is always in sq ft; a lot may read in acres (sizeLabel).
  const label = word === "lot" ? sizeLabel : sqftLabel;
  const X = label(have);
  const Y = askedSizeLabel(asked, label);
  if (asked.max != null && have > asked.max) return { verdict: "out", text: `${X} is bigger than the most asked (${Y})` };
  if (asked.min != null && noBudgetGiven(budget) && have > SIZE_NO_BUDGET_CAP * asked.min) {
    return { verdict: "out", text: `${X} is more than ${SIZE_NO_BUDGET_CAP} times the ${Y} asked, and no budget was given` };
  }
  const band = sizeBand(have, asked, from, cfg);
  if (band === "fits") {
    // 95% to 100% of the least asked is "about" the ask (rounding), so it reads as a plain fit; only a figure under that line is a near miss.
    if (!from && asked.min != null && have < asked.min * (1 - SIZE_ABOUT)) return { verdict: "fits", text: `${X} ${word} is a little under the ${Y} asked` };
    return { verdict: "fits", text: `${X} ${word} fits the ${Y} asked` };
  }
  if (band === "flex") {
    const pct = Math.round((((asked.min as number) - have) / (asked.min as number)) * 100);
    return { verdict: "held", hold: { kind: "flex", text: `${X} is ${pct}% under the ${Y} asked${FLEX_TAIL}` } };
  }
  return { verdict: "out", text: `${X} is too small for the ${Y} asked` };
}

/**
 * The sentence of an unknown size: it starts "Size unconfirmed" (the note the desk and the vendor reply carry), names what is missing,
 * and says the pair is scored lower. Pure.
 */
const unknownText = (what: string) => `Size unconfirmed: ${what}, scored lower`;

/**
 * The floor-area dimension: "unknown" (scored lower, not held) when the CRM's marker says the figure is unclear or is the land, when the
 * figure is missing, a range or a dotted figure, or when a commercial or land listing gives its floor as its land; else the band. The
 * marker never changes the lot.
 */
function floorGate(asked: Size, l: Listing, cfg: NearMiss, budget?: number | null): SizeGate {
  if (l.sizeBasis === "unclear") return { verdict: "unknown", text: unknownText("floor area unclear") };
  const land = squareFeetFigure(l);
  if (l.sizeBasis === "land" && land != null) return { verdict: "unknown", text: unknownText(`only the land area is listed (${sqftLabel(land)})`) };
  const unclear = squareFeetUnclear(l.squareFeet);
  if (unclear) return { verdict: "unknown", text: unknownText(unclear === "range" ? "floor area unclear (the listing gives a range)" : "floor area unclear (a dotted figure)") };
  const floor = listingFloorSqft(l);
  const lot = l.lotSqft != null && l.lotSqft > 0 ? l.lotSqft : null;
  if (floor == null) {
    if (lot != null) return { verdict: "unknown", text: unknownText(`only the land area is listed (${sqftLabel(lot)})`) };
    return { verdict: "unknown", text: unknownText("floor area not listed") };
  }
  // A commercial or land listing that gives the same figure for floor and land has not really stated its floor area. A figure the CRM
  // marks as the floor is trusted, so this guess is skipped for it.
  const commercialOrLand = l.propertyKind === "commercial" || l.propertyKind === "land";
  if (l.sizeBasis !== "floor" && commercialOrLand && lot != null && Math.abs(floor - lot) <= 0.01 * lot) {
    return { verdict: "unknown", text: unknownText(`floor area unclear (same figure as the land, ${sqftLabel(floor)})`) };
  }
  return bandGate(floor, asked, "floor area", l.sizeIsFrom === true, cfg, budget);
}

/** The lot dimension: "unknown" (scored lower, not held) when the listing gives no lot size, else the band. */
function lotGate(asked: Size, l: Listing, cfg: NearMiss, budget?: number | null): SizeGate {
  if (l.lotSqft == null || !(l.lotSqft > 0)) return { verdict: "unknown", text: unknownText("lot size not listed") };
  return bandGate(l.lotSqft, asked, "lot", l.sizeIsFrom === true, cfg, budget);
}

/**
 * The square footage verdict for one ask against one listing. The dimension is the ask's floor area when it names one, else its lot
 * size when it names one, else "none": the pair is scored exactly as before. `cfg` is the near-miss allowance (SIZE_NEAR_MISS by
 * default). `budget` is the ask's budget: the no-budget cap (SIZE_NO_BUDGET_CAP) applies when it is null or 0 or less, and not when it
 * is a positive figure or left out (undefined: the caller did not say, so no cap). Pure.
 */
export function sizeGate(ask: { floor?: Size | null; lot?: Size | null; budget?: number | null }, l: Listing, cfg: NearMiss = SIZE_NEAR_MISS): SizeGate {
  if (namesSize(ask.floor)) return floorGate(ask.floor, l, cfg, ask.budget);
  if (namesSize(ask.lot)) return lotGate(ask.lot, l, cfg, ask.budget);
  return { verdict: "none" };
}

/** A reason line with the gate's sentence on the end ("…, 19,000 sq ft floor area fits the 20,000 sq ft asked"). */
const withNote = (reason: string, text: string) => (reason ? `${reason}, ${text}` : text);

/**
 * A known size out of range (SIZE_OUT_PENALTY numeric) taken off a pair: the points go on the pair's `penalty.points` with the furnishing
 * and kind points, so reapplyPenalties keeps them. Never below 0. The sentence is added to the reason. Pure.
 */
function penalised<T extends AutomatchPair>(p: T, points: number, text: string): T {
  return { ...p, score: Math.max(0, p.score - points), reason: withNote(p.reason, text), penalty: { ...p.penalty, points: (p.penalty?.points ?? 0) + points, cap: p.penalty?.cap ?? null } };
}

/**
 * The score after an unknown size's penalty. When `fairFloor` is set (FAIR for residential, and for land or commercial:
 * SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL): a score at or above the floor drops by `points` but never below the floor because of it (so a
 * strong match can fall to FAIR, and no lower); a score under the floor drops by `points`, never below 0. When `fairFloor` is null there
 * is no floor, never below 0. Never below 0 in any case. Pure.
 */
export function applySizeUnknownPenalty(score: number, points: number, fairFloor: number | null): number {
  const after = score - points;
  if (fairFloor != null && score >= fairFloor) return Math.max(fairFloor, after);
  return Math.max(0, after);
}

/**
 * Whether a pair with an unconfirmed size may be emailed, given its band after the penalty. Only STRONG: a FAIR pair whose size is
 * unconfirmed is not emailed as a match (the softer "budget not given" email leaves it out too). Pure.
 */
export function sizeUnconfirmedMayBeEmailed(band: "strong" | "fair" | null): boolean {
  return band === "strong";
}

/** The words that name a land or commercial space in a request's text or type (a warehouse, office, retail, shop, showroom, venue, or commercial). */
const LAND_COMMERCIAL_WORDS = /\b(warehouses?|offices?|retail|shops?|showrooms?|venues?|commercial)\b/i;

/**
 * Whether the pair is after land or commercial space, so an unknown size costs SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL (floored at FAIR). It
 * is when the ask seeks land or commercial: its category is land or commercial (categoryOfRequest); or it names a warehouse or an office
 * (askSpaceUse); or it asks for a lot size only; or its type or text names a warehouse, office, retail, shop, showroom, venue or
 * commercial. Or when the LISTING is land or commercial (categoryOfListing), whatever the ask. Pure.
 */
export function landOrCommercialPair(ask: Pick<AutomatchAsk, "type" | "beds" | "text" | "floor" | "lot">, listing: Listing): boolean {
  const category = categoryOfRequest(ask.type ?? null, ask.beds ?? null);
  if (category === "land" || category === "commercial") return true;
  if (askSpaceUse(ask) != null) return true;
  if (namesSize(ask.lot) && !namesSize(ask.floor)) return true;
  if (LAND_COMMERCIAL_WORDS.test(ask.type ?? "") || LAND_COMMERCIAL_WORDS.test(ask.text ?? "")) return true;
  const listed = categoryOfListing(listing);
  return listed === "land" || listed === "commercial";
}

/**
 * The penalty an unknown size costs this pair: the land or commercial one (floored at SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL, FAIR) for
 * landOrCommercialPair, else the residential one (floored at FAIR). Pure.
 */
export function sizeUnknownPenaltyOf(ask: Pick<AutomatchAsk, "type" | "beds" | "text" | "floor" | "lot">, listing: Listing): { points: number; floor: number | null } {
  return landOrCommercialPair(ask, listing) ? { points: SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL, floor: SIZE_UNKNOWN_FLOOR_LAND_COMMERCIAL } : { points: SIZE_UNKNOWN_PENALTY, floor: FAIR };
}

/**
 * The pairs after the square footage and kind-of-space gates. An out pair (kind of space, or a size under 75% of the least asked, past a
 * stated maximum, or past the no-budget cap: see SIZE_OUT_PENALTY) is dropped. Else a "use" hold wins, with no size penalty: the held pair keeps its place with `sizeHold` set and the
 * hold's sentence added to its reason. A "flex" hold whose ask the agent has confirmed (`flexConfirmed`) is sent instead, with `sizeFlex`
 * set and a note that the client is flexible. An unknown size is sent with a penalty (sizeUnknownPenaltyOf: SIZE_UNKNOWN_PENALTY with the
 * FAIR floor, or the land and commercial one with none), the sentence added and `sizeUnknown` set, and the penalty kept on
 * `penalty.sizeUnknown`. A size fit (including a near miss and a bigger space) gets its sentence added; a kind-of-space fit adds nothing,
 * so a warehouse ask on a warehouse keeps its reason as it was. A pair with no size or use asked is untouched. Best order is kept. Pure:
 * the input pairs are not changed.
 *
 * `outPenalty` overrides SIZE_OUT_PENALTY (tests use it to take the numeric path). With a number, a size out pair is kept with that many
 * points off and its sentence, instead of being dropped. `nearMiss` overrides the near-miss allowance (SIZE_NEAR_MISS).
 */
export function applySizeGate<T extends AutomatchPair>(
  pairs: readonly T[],
  o: { flexConfirmed?: (askId: string) => FlexConfirm | undefined; outPenalty?: number | null; nearMiss?: NearMiss } = {},
): T[] {
  const outPenalty = o.outPenalty !== undefined ? o.outPenalty : SIZE_OUT_PENALTY;
  const cfg = o.nearMiss ?? SIZE_NEAR_MISS;
  const out: T[] = [];
  for (const p of pairs) {
    const size = sizeGate(p.ask, p.listing, cfg);
    const use = spaceUseGate(p.ask, p.listing);
    if (use.verdict === "out") continue;
    if (size.verdict === "out" && outPenalty == null) continue;
    if (use.verdict === "held") {
      // A use hold wins: the size is not scored against the pair (no size penalty on a pair held for its kind of space).
      out.push({ ...p, reason: withNote(p.reason, use.hold.text), sizeHold: use.hold });
    } else if (size.verdict === "out") {
      out.push(penalised(p, outPenalty ?? 0, size.text));
    } else if (size.verdict === "held") {
      const confirm = size.hold.kind === "flex" ? o.flexConfirmed?.(p.ask.id) : undefined;
      if (confirm) {
        const sentence = `${size.hold.text.replace(FLEX_TAIL, "")}; the client is confirmed flexible on size`;
        out.push({ ...p, reason: withNote(p.reason, sentence), sizeFlex: confirm });
      } else {
        out.push({ ...p, reason: withNote(p.reason, size.hold.text), sizeHold: size.hold });
      }
    } else if (size.verdict === "unknown") {
      const { points, floor } = sizeUnknownPenaltyOf(p.ask, p.listing);
      const score = applySizeUnknownPenalty(p.score, points, floor);
      const penalty = { ...p.penalty, points: p.penalty?.points ?? 0, cap: p.penalty?.cap ?? null, sizeUnknown: { points, floor } };
      out.push({ ...p, score, reason: withNote(p.reason, size.text), penalty, sizeUnknown: { points, text: size.text } });
    } else if (size.verdict === "fits") {
      out.push({ ...p, reason: withNote(p.reason, size.text) });
    } else {
      out.push(p);
    }
  }
  return out;
}

/**
 * A CRM client's size ask as the gate reads it, in canonical sq ft (CRM draft PR #62, not merged, so every column may be missing).
 * With size_min or size_max set: the figures in size_unit (acres converted with SQFT_PER_ACRE; sq ft as is, and a missing unit reads
 * as sq ft), on the land ("land") as `lot`, else (floor, or no type) as `floor`. Neither set: the old square_feet_min, a minimum floor
 * area. No size at all: nothing, so the client is not gated. A figure of zero or less is no figure. Pure.
 */
export function clientSizeAsk(c: Pick<CrmClientDemand, "sizeMin" | "sizeMax" | "sizeUnit" | "sizeAreaType" | "squareFeetMin">): { floor?: Size; lot?: Size } {
  const factor = c.sizeUnit === "acres" ? SQFT_PER_ACRE : 1;
  const scaled = (n: number | null | undefined) => (n != null && n > 0 ? Math.round(n * factor) : null);
  const min = scaled(c.sizeMin);
  const max = scaled(c.sizeMax);
  if (min != null || max != null) {
    const size: Size = { min, max };
    return c.sizeAreaType === "land" ? { lot: size } : { floor: size };
  }
  if (c.squareFeetMin != null && c.squareFeetMin > 0) return { floor: { min: c.squareFeetMin, max: null } };
  return {};
}

/**
 * The CRM's own size confirm for a client, as the gate's FlexConfirm: only when the client is flagged flexible AND the confirm time is
 * set (a flag with no time is not confirmed). `by` is "CRM record": the staff uuid is never shown as a name. Pure.
 */
export function clientFlexConfirm(c: Pick<CrmClientDemand, "sizeFlexible" | "sizeFlexibleAt">): FlexConfirm | undefined {
  return c.sizeFlexible === true && c.sizeFlexibleAt ? { by: "CRM record", at: c.sizeFlexibleAt } : undefined;
}

/**
 * The rows an agent email may be built from: every row without a size hold. The one filter the alert paths (node/automatch-alert.ts),
 * the daily summary and the admin digest use, so a held row is never emailed, and so never recorded as sent.
 */
export function emailable<T extends { sizeHold?: SizeHold }>(rows: readonly T[]): T[] {
  return rows.filter((r) => !r.sizeHold);
}

/** The staff-facing name of a hold, for the desk's note ("Held: confirm size flexibility", "Held: confirm the kind of space", "Held: check the request, it may cover several clients"). */
export function holdLabel(hold: SizeHold): string {
  if (hold.kind === "review") return "Held: check the request, it may cover several clients";
  return hold.kind === "flex" ? "Held: confirm size flexibility" : "Held: confirm the kind of space";
}


/* ---------------- a stored size against a search's size bounds ---------------- */

/**
 * How a stored size sits against a size bound, for a desk search (search-store.ts) and the CRM's search_properties. "fits" is inside
 * the bounds, "out" is a KNOWN size outside them (dropped), and "unconfirmed" is a size that can't be compared (missing, not above
 * zero, or a range): kept and flagged, never treated as in range or out.
 */
export type SizeFilterVerdict = "fits" | "unconfirmed" | "out";

/**
 * A stored size as one comparable figure: the min, else the max, when it is above zero and is not a range (both ends set and
 * different). Null when it is missing, not above zero, or a range. Pure.
 */
export function knownSizeFigure(s: Size | null | undefined): number | null {
  if (!s) return null;
  if (s.min != null && s.max != null && s.min !== s.max) return null;
  const figure = s.min ?? s.max ?? null;
  return figure != null && figure > 0 ? figure : null;
}

/**
 * A stored size against the asked bounds (sq ft): no bound asked is "fits"; a size with no known figure is "unconfirmed"; a known
 * figure below the min or above the max is "out"; otherwise "fits". Pure.
 */
export function sizeFilterVerdict(have: Size | null | undefined, asked: { min?: number | null; max?: number | null }, from = false): SizeFilterVerdict {
  const lo = asked.min ?? null;
  const hi = asked.max ?? null;
  if (lo == null && hi == null) return "fits";
  const figure = knownSizeFigure(have);
  if (figure == null) return "unconfirmed";
  // A "from" size is a minimum available: a typed minimum never excludes it. A typed maximum below the smallest figure still does.
  if (hi != null && figure > hi) return "out";
  if (!from && lo != null && figure < lo) return "out";
  return "fits";
}

/**
 * A desk row's floor and lot against a search's size filters. The floor bound is judged on the row's floor area; the lot bound (in
 * acres or sq ft, converted to sq ft as the store does) on its lot. Either dimension "out" makes the row "out"; else either
 * "unconfirmed" makes it "unconfirmed"; else "fits". With no size filter set, "fits". Pure.
 */
export function searchSizeFilterVerdict(
  row: { floorSqftMin?: number | null; floorSqftMax?: number | null; lotSqftMin?: number | null; lotSqftMax?: number | null; sizeIsFrom?: boolean | null },
  filters: { minSquareFeet?: number | null; maxSquareFeet?: number | null; minLotSize?: number | null; maxLotSize?: number | null; lotSizeUnit?: "acres" | "sq_ft" | null },
): SizeFilterVerdict {
  const from = row.sizeIsFrom === true;
  const verdicts: SizeFilterVerdict[] = [];
  if (filters.minSquareFeet != null || filters.maxSquareFeet != null) {
    verdicts.push(sizeFilterVerdict({ min: row.floorSqftMin ?? null, max: row.floorSqftMax ?? null }, { min: filters.minSquareFeet, max: filters.maxSquareFeet }, from));
  }
  if (filters.minLotSize != null || filters.maxLotSize != null) {
    const factor = filters.lotSizeUnit === "acres" ? SQFT_PER_ACRE : 1;
    const bound = (n: number | null | undefined) => (n == null ? null : Math.round(n * factor));
    verdicts.push(
      sizeFilterVerdict({ min: row.lotSqftMin ?? null, max: row.lotSqftMax ?? null }, { min: bound(filters.minLotSize), max: bound(filters.maxLotSize) }, from),
    );
  }
  if (verdicts.includes("out")) return "out";
  if (verdicts.includes("unconfirmed")) return "unconfirmed";
  return "fits";
}

/**
 * The results with the confirmed-size matches first, then the size-unconfirmed ones; each group keeps its order (a stable partition).
 * The lists are already ordered by score (or recency), so the result is best-first within each group. Pure.
 */
export function confirmedSizeFirst<T>(rows: readonly T[], unconfirmed: (row: T) => boolean): T[] {
  return [...rows.filter((r) => !unconfirmed(r)), ...rows.filter((r) => unconfirmed(r))];
}
