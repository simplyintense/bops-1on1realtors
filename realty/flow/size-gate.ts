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
 * A flexible hold can be cleared by the agent's confirm (`flexConfirmed`: the client said they can go smaller), so that pair is sent
 * with a note. A confirm never clears a "verify" hold (no floor area to check) or a "use" hold (the kind of space, space-use.ts), and
 * never brings back an out pair. The kind-of-space check runs alongside the size check: a warehouse ask is not sent office space.
 *
 * An ambiguous size (a text that names several different figures for one kind, "Office 1: 240 sq ft, Office 4: 280 sq ft", see
 * findSizesDetailed) is stored as no size. On a request that means no size asked: no gate, the pair is scored as before. On a listing
 * it means no size listed, so the gate holds the match for verification rather than guessing which figure is the listing's.
 */

import { askedSizeLabel, SQFT_PER_ACRE, sizeLabel, sizeOfField, sqftLabel, type Size } from "./size.ts";
import { spaceUseGate } from "./space-use.ts";
import type { AutomatchPair } from "./automatch.ts";
import type { Listing } from "./source.ts";
import type { CrmClientDemand } from "../crm.ts";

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

/**
 * A held pair's hold, covering the size check and the kind-of-space check (the field is still named sizeHold): "flex" (the agent
 * confirms the client can go smaller), "verify" (check the floor area first), or "use" (check the kind of space first).
 */
export type SizeHold = { kind: "flex" | "verify" | "use"; text: string };
/** The agent's confirm that the client can go smaller: who confirmed, and when (ISO). */
export type FlexConfirm = { by: string; at: string };
/** The tail of a flexible hold's sentence, which a confirm replaces with its own. */
const FLEX_TAIL = ": confirm the client can go smaller before sending";
export type SizeGate =
  | { verdict: "none" }
  | { verdict: "fits"; text: string }
  | { verdict: "held"; hold: SizeHold }
  | { verdict: "out"; text: string };

/** A size the ask actually names: a minimum or a maximum set. */
const namesSize = (s: Size | null | undefined): s is Size => !!s && (s.min != null || s.max != null);

/**
 * The figure a listing's squareFeet gives, canonical sq ft (min, else max), whatever it measures. Null when it is missing,
 * unparseable, or not above zero.
 */
function squareFeetFigure(l: Pick<Listing, "squareFeet">): number | null {
  const size = sizeOfField(l.squareFeet ?? null, "sqft");
  const v = size?.min ?? size?.max ?? null;
  return v != null && v > 0 ? v : null;
}

/**
 * The floor area a listing shows, canonical sq ft: the squareFeet figure, but never a land figure. Null when the figure is missing or
 * unparseable, and when the CRM marks it as the land ("land") or as unclear ("unclear"), so the gate holds it for verification rather
 * than guessing. Pure.
 */
export function listingFloorSqft(l: Pick<Listing, "squareFeet" | "sizeBasis">): number | null {
  if (l.sizeBasis === "land" || l.sizeBasis === "unclear") return null;
  return squareFeetFigure(l);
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
    return { verdict: "held", hold: { kind: "flex", text: `${X} is ${pct}% under the ${Y} asked${FLEX_TAIL}` } };
  }
  if (band === "under") return { verdict: "out", text: `${X} is too small for the ${Y} asked` };
  return { verdict: "out", text: `${X} is far bigger than the ${Y} asked` };
}

/**
 * The floor-area dimension: held for verification when the CRM's marker says the figure is unclear or is the land, when the figure is
 * missing, or when a commercial or land listing gives its floor as its land; else the band. The marker never changes the lot.
 */
function floorGate(asked: Size, l: Listing): SizeGate {
  if (l.sizeBasis === "unclear") return { verdict: "held", hold: { kind: "verify", text: "Floor area unclear: verify before sending" } };
  const land = squareFeetFigure(l);
  if (l.sizeBasis === "land" && land != null) return { verdict: "held", hold: { kind: "verify", text: `Only the land area is listed (${sqftLabel(land)}): verify the floor area before sending` } };
  const floor = listingFloorSqft(l);
  const lot = l.lotSqft != null && l.lotSqft > 0 ? l.lotSqft : null;
  if (floor == null) {
    if (lot != null) return { verdict: "held", hold: { kind: "verify", text: `Only the land area is listed (${sqftLabel(lot)}): verify the floor area before sending` } };
    return { verdict: "held", hold: { kind: "verify", text: "Floor area not listed: verify it before sending" } };
  }
  // A commercial or land listing that gives the same figure for floor and land has not really stated its floor area. A figure the CRM
  // marks as the floor is trusted, so this guess is skipped for it.
  const commercialOrLand = l.propertyKind === "commercial" || l.propertyKind === "land";
  if (l.sizeBasis !== "floor" && commercialOrLand && lot != null && Math.abs(floor - lot) <= 0.01 * lot) {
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
 * The pairs after the square footage and kind-of-space gates: an out pair (either gate) is dropped. Else a "use" hold wins, then a
 * size hold: the held pair keeps its place with `sizeHold` set and the hold's sentence added to its reason. A "flex" hold whose ask
 * the agent has confirmed (`flexConfirmed`) is sent instead, with `sizeFlex` set and a note that the client is flexible. A size fit
 * gets its sentence added; a kind-of-space fit adds nothing, so a warehouse ask on a warehouse keeps its reason as it was. A pair with
 * no size or use asked is untouched. Best order is kept. Pure: the input pairs are not changed.
 */
export function applySizeGate<T extends AutomatchPair>(pairs: readonly T[], o: { flexConfirmed?: (askId: string) => FlexConfirm | undefined } = {}): T[] {
  const out: T[] = [];
  for (const p of pairs) {
    const size = sizeGate(p.ask, p.listing);
    const use = spaceUseGate(p.ask, p.listing);
    if (size.verdict === "out" || use.verdict === "out") continue;
    if (use.verdict === "held") {
      out.push({ ...p, reason: withNote(p.reason, use.hold.text), sizeHold: use.hold });
    } else if (size.verdict === "held") {
      const confirm = size.hold.kind === "flex" ? o.flexConfirmed?.(p.ask.id) : undefined;
      if (confirm) {
        const sentence = `${size.hold.text.replace(FLEX_TAIL, "")}; the client is confirmed flexible on size`;
        out.push({ ...p, reason: withNote(p.reason, sentence), sizeFlex: confirm });
      } else {
        out.push({ ...p, reason: withNote(p.reason, size.hold.text), sizeHold: size.hold });
      }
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

/** The staff-facing name of a hold, for the desk's note ("Held: confirm size flexibility", "Held: verify floor area", "Held: confirm the kind of space"). */
export function holdLabel(hold: SizeHold): string {
  if (hold.kind === "flex") return "Held: confirm size flexibility";
  if (hold.kind === "use") return "Held: confirm the kind of space";
  return "Held: verify floor area";
}

