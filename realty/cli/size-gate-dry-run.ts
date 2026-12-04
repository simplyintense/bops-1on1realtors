import { fileURLToPath } from "node:url";
import type { AreaResolver } from "../flow/areas.ts";
import { ourListingKey } from "../flow/agent-feedback.ts";
import type { CrmSeam } from "../flow/crm-seam.ts";
import { bandOf, type AutomatchAsk } from "../flow/automatch.ts";
import { askedSizeLabel, sizeLabel, sqftLabel, type Size } from "../flow/size.ts";
import { applySizeUnknownPenalty, listingFloorSqft, SIZE_OUT_PENALTY, sizeBand, sizeGate, sizeUnconfirmedMayBeEmailed, sizeUnknownPenaltyOf } from "../flow/size-gate.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun, type AutomatchRow } from "../node/automatch.ts";
import { argValue, searchRoot } from "./search-args.ts";

/**
 * Auto-Match's square footage gate, as a dry run: read only, sends nothing, writes nothing. It runs the matching twice, once with the
 * gate off (`sizeGate: false`, the desk as it was) and once with it on, and compares the strong and fair pairs by ask and listing.
 *   npm run realty:size-gate-dry-run
 *   npm run realty:size-gate-dry-run -- --ask <ask id> --ask <ask id>   (every pair of those asks, before and after)
 *   npm run realty:size-gate-dry-run -- --root DIR                        (another store root)
 * It never prints a phone number, an email, a sender's name, or an env value: an ask is shown by its id, area, type, listing type and
 * asked size only. Its counts are of the pairs at 50 and above (the desk's rows, after folding the reposts).
 */

/**
 * How a before pair fares under the gate: unchanged, excluded (too small or too big), held (flexibility), or scored lower (the size
 * can't be compared, or a known out size kept with SIZE_OUT_PENALTY). A scored-lower pair is still sent.
 */
export type Outcome = "unchanged" | "excluded under" | "excluded over" | "held flex" | "scored lower";

type Compared = {
  row: AutomatchRow;
  band: "strong" | "fair";
  outcome: Outcome;
  text: string | null;
  /** The score once the gate has taken its points off (a scored-lower pair): the band it would be emailed in. */
  after: number;
  ask: AutomatchAsk;
  listing: Listing | null;
};

/** The asked size as the gate reads it: the floor area when named, else the lot. Null when none is named. */
function askedOf(ask: AutomatchAsk): { word: "floor area" | "lot"; asked: Size } | null {
  if (ask.floor && (ask.floor.min != null || ask.floor.max != null)) return { word: "floor area", asked: ask.floor };
  if (ask.lot && (ask.lot.min != null || ask.lot.max != null)) return { word: "lot", asked: ask.lot };
  return null;
}

/** The figure the gate reads for the dimension the ask names: the floor area, or the lot. Null when the listing gives none. */
function readOf(ask: AutomatchAsk, l: Listing): number | null {
  return askedOf(ask)?.word === "floor area" ? listingFloorSqft(l) : (l.lotSqft ?? null);
}

/** The score a scored-lower pair keeps: the unknown size's penalty (with its floor), or the known out size's SIZE_OUT_PENALTY. Else unchanged. */
function afterScoreOf(score: number, ask: AutomatchAsk, l: Listing, outcome: Outcome): number {
  if (outcome !== "scored lower") return score;
  if (sizeGate(ask, l).verdict === "unknown") {
    const { points, floor } = sizeUnknownPenaltyOf(ask, l);
    return applySizeUnknownPenalty(score, points, floor);
  }
  return Math.max(0, score - (SIZE_OUT_PENALTY ?? 0));
}

/** The outcome of one before pair under the gate, with the gate's own sentence. */
function outcomeOf(ask: AutomatchAsk, l: Listing): { outcome: Outcome; text: string | null } {
  const g = sizeGate(ask, l);
  if (g.verdict === "none" || g.verdict === "fits") return { outcome: "unchanged", text: g.verdict === "fits" ? g.text : null };
  if (g.verdict === "held") return { outcome: "held flex", text: g.hold.text };
  if (g.verdict === "unknown" || SIZE_OUT_PENALTY != null) return { outcome: "scored lower", text: g.text };
  const asked = askedOf(ask);
  const have = readOf(ask, l);
  const band = asked && have != null ? sizeBand(have, asked.asked) : null;
  return { outcome: band === "over" ? "excluded over" : "excluded under", text: g.text };
}

/** Each before pair (gate off) with its outcome under the gate. The listing is looked up by its match key. */
function compare(before: readonly AutomatchRow[], listings: ReadonlyMap<string, Listing>): Compared[] {
  return before.map((row) => {
    const band = bandOf(row.score) ?? "fair";
    const listing = listings.get(row.listingKey) ?? null;
    const ask = row.ask;
    if (!listing) return { row, band, outcome: "unchanged", text: null, after: row.score, ask, listing: null };
    const got = outcomeOf(ask, listing);
    return { row, band, ...got, after: afterScoreOf(row.score, ask, listing, got.outcome), ask, listing };
  });
}

/** The asked size in words, for a line: "20,000 sq ft or more" (floor) or "1 acre or more" (lot). "not asked" when none. */
function askedText(ask: AutomatchAsk): string {
  const a = askedOf(ask);
  if (!a) return "no size asked";
  return a.word === "floor area" ? askedSizeLabel(a.asked, sqftLabel) : askedSizeLabel(a.asked, sizeLabel);
}

/** A listing's figure as it was read: "floor 24,000 sq ft", "lot 1 acre", or "not listed". */
function readText(l: Listing | null): string {
  if (!l) return "listing not found";
  const floor = listingFloorSqft(l);
  return [floor != null ? `floor ${sqftLabel(floor)}` : "floor not listed", l.lotSqft ? `lot ${sizeLabel(l.lotSqft)}` : "lot not listed"].join(", ");
}

export type SizeGateDryRun = {
  before: { strong: number; fair: number };
  after: { strong: number; fair: number };
  /** Before pairs by band: how the gate treats them. */
  byBand: Record<"strong" | "fair", Record<Outcome, number>>;
  /** Before strong pairs from agents' (non-1on1) asks that would no longer be emailed: excluded or held. */
  strongNotEmailed: number;
  /** The before pairs for each --ask id. */
  asks: Record<string, Compared[]>;
  /** Up to SAMPLE changed pairs. */
  sample: Compared[];
  compared: Compared[];
};

export const SAMPLE = 15;

/** The gate's dry run: the matching twice (gate off, gate on), compared. Read only: the CRM is read, nothing is sent. */
export async function sizeGateDryRun(o: { root?: string; asks?: readonly string[]; seam?: CrmSeam; areas?: AreaResolver } = {}): Promise<SizeGateDryRun> {
  const root = o.root ?? searchRoot();
  const opts = { root, seam: o.seam, areas: o.areas };
  const off = await automatchRun({ ...opts, sizeGate: false });
  const on = await automatchRun(opts);
  const listings = new Map(off.listings.map((l) => [ourListingKey(l), l] as const));
  const compared = compare(off.result.pairs, listings);
  const zero = (): Record<Outcome, number> => ({ unchanged: 0, "excluded under": 0, "excluded over": 0, "held flex": 0, "scored lower": 0 });
  const byBand = { strong: zero(), fair: zero() };
  for (const c of compared) byBand[c.band][c.outcome] += 1;
  // A strong pair stops being emailed when the gate drops it, holds it, or takes its points off and it is no longer strong.
  const strongNotEmailed = compared.filter((c) => c.band === "strong" && !c.row.ourAgent && (c.outcome === "excluded under" || c.outcome === "excluded over" || c.outcome === "held flex" || (c.outcome === "scored lower" && !sizeUnconfirmedMayBeEmailed(bandOf(c.after))))).length;
  const asks: Record<string, Compared[]> = {};
  for (const id of o.asks ?? []) asks[id] = compared.filter((c) => c.ask.id === id);
  const sample = compared.filter((c) => c.outcome !== "unchanged").slice(0, SAMPLE);
  return {
    before: { strong: off.result.strong, fair: off.result.fair },
    after: { strong: on.result.strong, fair: on.result.fair },
    byBand,
    strongNotEmailed,
    asks,
    sample,
    compared,
  };
}

function line(c: Compared): string {
  return `${c.ask.area} · ${c.ask.type ?? "type not given"} · ${c.ask.listingType} · asked ${askedText(c.ask)} · ${c.listing?.title ?? c.row.listing.title} · ${readText(c.listing)} → ${c.outcome}${c.text ? `: ${c.text}` : ""}`;
}

/** The short text summary the command prints before the JSON. */
export function summaryText(r: SizeGateDryRun): string {
  const out: string[] = [];
  out.push("1on1 CRM Automatch · size gate dry run · read only, nothing sent, nothing written");
  out.push(`Before (gate off): strong ${r.before.strong}, fair ${r.before.fair}`);
  out.push(`After  (gate on):  strong ${r.after.strong}, fair ${r.after.fair}`);
  for (const band of ["strong", "fair"] as const) {
    const b = r.byBand[band];
    const total = Object.values(b).reduce((n, v) => n + v, 0);
    out.push(
      `Before ${band} (${total}): excluded ${b["excluded under"] + b["excluded over"]} (under ${b["excluded under"]}, over ${b["excluded over"]}), held flex ${b["held flex"]}, scored lower ${b["scored lower"]}, unchanged ${b.unchanged}`,
    );
  }
  out.push(`Before strong pairs from agents' asks that would no longer be emailed: ${r.strongNotEmailed}`);
  for (const [id, cs] of Object.entries(r.asks)) {
    out.push(`Ask ${id} (pairs at 50 and above, before the gate):`);
    if (!cs.length) out.push("  none");
    for (const c of cs) out.push(`  ${c.row.score} ${c.band} · ${line(c)}`);
  }
  out.push(`Sample of changed pairs (up to ${SAMPLE}):`);
  if (!r.sample.length) out.push("  none");
  for (const c of r.sample) out.push(`  ${line(c)}`);
  return out.join("\n");
}

/** The JSON the command prints: counts, the asks asked for, and the sample. No contact details. */
export function reportJson(r: SizeGateDryRun) {
  const pair = (c: Compared) => ({
    askId: c.ask.id,
    area: c.ask.area,
    type: c.ask.type,
    listingType: c.ask.listingType,
    asked: askedText(c.ask),
    score: c.row.score,
    band: c.band,
    listingTitle: c.listing?.title ?? c.row.listing.title,
    listingArea: c.listing?.area ?? c.row.listing.area,
    read: readText(c.listing),
    outcome: c.outcome,
    text: c.text,
  });
  return {
    before: r.before,
    after: r.after,
    byBand: r.byBand,
    strongNotEmailed: r.strongNotEmailed,
    asks: Object.fromEntries(Object.entries(r.asks).map(([id, cs]) => [id, cs.map(pair)])),
    sample: r.sample.map(pair),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const asks = argv.flatMap((a, i) => (a === "--ask" && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? [argv[i + 1]] : []));
  const r = await sizeGateDryRun({ root: argValue("root", argv) || searchRoot(argv), asks });
  console.log(summaryText(r));
  console.log(JSON.stringify(reportJson(r), null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(`Size gate dry run failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
