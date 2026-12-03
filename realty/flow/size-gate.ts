/**
 * Square footage as a firm check in Auto-Match, for rent and sale, whenever the request names a size.
 *
 * Office feedback (Wendy): "If someone wants about 20,000 sq ft of warehouse space, don't send 5,000 or 10,000 sq ft, or anything far
 * too big. If the client is flexible, 18,000 might work, or possibly 15,000 at the lower end. Have the agent confirm that flexibility
 * before sending. For warehouses, check the actual floor area available to the client. If the listing only gives the land area or the
 * floor area is unclear, hold it for verification."
 *
 * So a pair is one of four things: fits (sent as normal), held for the agent to confirm first, out (dropped from every count and
 * list), or no gate at all when the request names no size. Nothing here sends or writes; the held pairs are kept out of every agent
 * email by the alert paths (emailable), and shown on the desk with a note. Staff-facing wording only. Portable: no node:*, no next.
 *
 * An ambiguous size (a text that names several different figures for one kind, "Office 1: 240 sq ft, Office 4: 280 sq ft", see
 * findSizesDetailed) is stored as no size. On a request that means no size asked: no gate, the pair is scored as before. On a listing
 * it means no size listed, so the gate holds the match for verification rather than guessing which figure is the listing's.
 */

import { askedSizeLabel, sizeLabel, sizeOfField, sqftLabel, type Size } from "./size.ts";
import type { AutomatchPair } from "./automatch.ts";
import type { Listing } from "./source.ts";

/**
 * "About" the asked size: at or above 95% of the least asked is a fit. The 5% is rounding only, so "about 20,000" covers 19,000 and
 * up, and 19,000 is not flagged. Anything under that, down to SIZE_FLEX, needs the agent to check flexibility.
 */
export const SIZE_ABOUT = 0.05;
/**
 * The flexible band: from 75% up to (not including) 95% of the least asked is HELD, not sent, until the agent confirms the client can
 * go smaller. Wendy's example: for 20,000 sq ft, 18,000 and 15,000 are the "might work" sizes. Below 75% (under 15,000 for 20,000) is
 * out: too small to be worth the client's time.
 */
export const SIZE_FLEX = 0.25;
/**
 * A stated maximum (a range, or "up to"): more than 25% past it is out, "far too big". A range of 10,000 to 25,000 therefore takes
 * up to 31,250, the bigger end being the client's own limit, plus a little for rounding.
 */
export const SIZE_OVER_RANGE = 0.25;
/**
 * A single figure or a minimum with no maximum: more than 50% past it is out. A single figure is often "about" or "at least", so a
 * little more is fine (30,000 for 20,000 is still a fit), but 60,000 for 20,000 is three times the ask and is not.
 */
export const SIZE_OVER_SINGLE = 0.5;

/** A held pair's hold: "flex" (the agent confirms the client can go smaller) or "verify" (check the figure first). */
export type SizeHold = { kind: "flex" | "verify"; text: string };
export type SizeGate =
  | { verdict: "none" }
  | { verdict: "fits"; text: string }
  | { verdict: "held"; hold: SizeHold }
  | { verdict: "out"; text: string };

/** A size the ask actually names: a minimum or a maximum set. */
const namesSize = (s: Size | null | undefined): s is Size => !!s && (s.min != null || s.max != null);

/**
 * The floor area a listing shows, canonical sq ft: the CRM's squareFeet read as a size (min, else max). Null when it is missing,
 * unparseable, or not above zero, so the gate holds it for verification rather than guessing.
 */
export function listingFloorSqft(l: Pick<Listing, "squareFeet">): number | null {
  const size = sizeOfField(l.squareFeet ?? null, "sqft");
  const v = size?.min ?? size?.max ?? null;
  return v != null && v > 0 ? v : null;
}

/**
 * Where a figure sits against what was asked. "fits" at or above 95% of the least asked (or any size up to the cap, when there is no
 * least: "up to X"); "flex" from 75% up to 95%; "under" below 75%; "over" past the cap (a stated maximum plus 25%, or a single figure
 * plus 50%). The cap is checked first, so an oversized figure is "over" even when it is also above the least. Pure.
 */
export function sizeBand(have: number, asked: Size): "fits" | "flex" | "under" | "over" {
  const lo = asked.min;
  const cap = asked.max != null ? asked.max * (1 + SIZE_OVER_RANGE) : (lo ?? 0) * (1 + SIZE_OVER_SINGLE);
  if (have > cap) return "over";
  if (lo == null) return "fits";
  if (have >= lo * (1 - SIZE_ABOUT)) return "fits";
  if (have >= lo * (1 - SIZE_FLEX)) return "flex";
  return "under";
}

/**
 * The band for one dimension (floor or lot), as a gate verdict. `word` is "floor area" or "lot" in the wording; `have` is the
 * listing's figure, and `asked` the ask's size. Pure.
 */
function bandGate(have: number, asked: Size, word: "floor area" | "lot"): SizeGate {
  // A floor area is always in sq ft; a lot may read in acres (sizeLabel).
  const label = word === "lot" ? sizeLabel : sqftLabel;
  const X = label(have);
  const Y = askedSizeLabel(asked, label);
  const band = sizeBand(have, asked);
  if (band === "fits") return { verdict: "fits", text: `${X} ${word} fits the ${Y} asked` };
  if (band === "flex") {
    const pct = Math.round((((asked.min as number) - have) / (asked.min as number)) * 100);
    return { verdict: "held", hold: { kind: "flex", text: `${X} is ${pct}% under the ${Y} asked: confirm the client can go smaller before sending` } };
  }
  if (band === "under") return { verdict: "out", text: `${X} is too small for the ${Y} asked` };
  return { verdict: "out", text: `${X} is far bigger than the ${Y} asked` };
}

/** The floor-area dimension: held for verification when the figure is missing or cannot be trusted, else the band. */
function floorGate(asked: Size, l: Listing): SizeGate {
  const floor = listingFloorSqft(l);
  const lot = l.lotSqft != null && l.lotSqft > 0 ? l.lotSqft : null;
  if (floor == null) {
    if (lot != null) return { verdict: "held", hold: { kind: "verify", text: `Only the land area is listed (${sqftLabel(lot)}): verify the floor area before sending` } };
    return { verdict: "held", hold: { kind: "verify", text: "Floor area not listed: verify it before sending" } };
  }
  // A commercial or land listing that gives the same figure for floor and land has not really stated its floor area.
  const commercialOrLand = l.propertyKind === "commercial" || l.propertyKind === "land";
  if (commercialOrLand && lot != null && Math.abs(floor - lot) <= 0.01 * lot) {
    return { verdict: "held", hold: { kind: "verify", text: `Floor area unclear (same figure as the land, ${sqftLabel(floor)}): verify before sending` } };
  }
  return bandGate(floor, asked, "floor area");
}

/** The lot dimension: held when the listing gives no lot size, else the band. */
function lotGate(asked: Size, l: Listing): SizeGate {
  if (l.lotSqft == null || !(l.lotSqft > 0)) return { verdict: "held", hold: { kind: "verify", text: "Lot size not listed: verify it before sending" } };
  return bandGate(l.lotSqft, asked, "lot");
}

/**
 * The square footage verdict for one ask against one listing. The dimension is the ask's floor area when it names one, else its lot
 * size when it names one, else "none": the pair is scored exactly as before. Pure.
 */
export function sizeGate(ask: { floor?: Size | null; lot?: Size | null }, l: Listing): SizeGate {
  if (namesSize(ask.floor)) return floorGate(ask.floor, l);
  if (namesSize(ask.lot)) return lotGate(ask.lot, l);
  return { verdict: "none" };
}

/** A reason line with the gate's sentence on the end ("…, 19,000 sq ft floor area fits the 20,000 sq ft asked"). */
const withNote = (reason: string, text: string) => (reason ? `${reason}, ${text}` : text);

/**
 * The pairs after the square footage gate: an out pair is dropped, a held pair keeps its place with `sizeHold` set and the hold's
 * sentence added to its reason, a fitting pair gets the fit sentence added, and a pair with no size asked is untouched. Best order
 * is kept. Pure: the input pairs are not changed.
 */
export function applySizeGate<T extends AutomatchPair>(pairs: readonly T[]): T[] {
  const out: T[] = [];
  for (const p of pairs) {
    const g = sizeGate(p.ask, p.listing);
    if (g.verdict === "none") out.push(p);
    else if (g.verdict === "out") continue;
    else if (g.verdict === "fits") out.push({ ...p, reason: withNote(p.reason, g.text) });
    else out.push({ ...p, reason: withNote(p.reason, g.hold.text), sizeHold: g.hold });
  }
  return out;
}

/**
 * The rows an agent email may be built from: every row without a size hold. The one filter the alert paths (node/automatch-alert.ts),
 * the daily summary and the admin digest use, so a held row is never emailed, and so never recorded as sent.
 */
export function emailable<T extends { sizeHold?: SizeHold }>(rows: readonly T[]): T[] {
  return rows.filter((r) => !r.sizeHold);
}

/** The staff-facing name of a hold, for the desk's note ("Held: confirm size flexibility", "Held: verify floor area"). */
export function holdLabel(hold: SizeHold): string {
  return hold.kind === "flex" ? "Held: confirm size flexibility" : "Held: verify floor area";
}

