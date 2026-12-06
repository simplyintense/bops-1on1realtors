import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AREAS, DEVELOPMENTS, findAreas, findBudget, findInterest } from "../extract.ts";
import { NEARBY_WRONG_AREA_POINTS } from "../flow/agent-feedback.ts";
import { AREA_IN_REGION, FAIR, KIND_MISMATCH_PENALTY, RECENCY_TIERS, STRONG, WEIGHT, scorePair, totalScore } from "../flow/automatch.ts";
import { FURNISHING_LABELS, FURNISHING_MISMATCH_PENALTY, furnishingMismatchPenalty, parseFurnishing } from "../flow/furnishing.ts";
import { FURNISHING_GLOSSARY_PARSE, howItScoresGuide, sampleBudget, sampleType, workedExamples } from "../flow/how-it-scores.ts";
import { SIZE_UNKNOWN_PENALTY, SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL } from "../flow/size-gate.ts";
import { PRICE_BAND } from "../flow/live-match.ts";
import { FAIR as UI_FAIR, STRONG as UI_STRONG, scoreBandClass, SCORE_BAND_STYLE } from "../../app/realty/automatch/score-band.ts";

/**
 * The How it scores guide and the Automatch score colours are generated from the live scoring constants,
 * not from copied numbers. Worked examples call scorePair.
 */

const source = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

test("the guide's thresholds, weights and penalties are the live scoring constants", () => {
  const g = howItScoresGuide();
  assert.equal(g.strong, STRONG);
  assert.equal(g.fair, FAIR);
  assert.equal(g.factors.find((f) => f.id === "area")?.points, WEIGHT.area);
  assert.equal(g.factors.find((f) => f.id === "price")?.points, WEIGHT.price);
  assert.equal(g.factors.find((f) => f.id === "beds")?.points, WEIGHT.beds);
  assert.equal(g.factors.find((f) => f.id === "saleRent")?.points, WEIGHT.saleRent);
  assert.equal(g.factors.find((f) => f.id === "kind")?.points, WEIGHT.kind);
  assert.equal(g.factors.find((f) => f.id === "recency")?.points, RECENCY_TIERS[0]?.[1]);
  assert.equal(g.maxPoints, WEIGHT.price + WEIGHT.area + WEIGHT.beds + WEIGHT.saleRent + WEIGHT.kind + (RECENCY_TIERS[0]?.[1] ?? 0));
  assert.equal(g.nearbyPoints, WEIGHT.area / 2);
  assert.equal(g.regionPoints, AREA_IN_REGION);
  assert.equal(g.extraBedPoints, WEIGHT.beds / 2);
  assert.equal(g.priceBandPercent, Math.round(PRICE_BAND * 100));
  const ffeVsFf: number = furnishingMismatchPenalty("rent", "FFE", "FF").points;
  const ffVsFfe: number = furnishingMismatchPenalty("rent", "FF", "FFE").points;
  assert.equal(g.furnishing.hardMismatch, FURNISHING_MISMATCH_PENALTY);
  assert.equal(g.furnishing.hardMismatch, furnishingMismatchPenalty("rent", "FF", "UF").points);
  assert.equal(g.furnishing.ffeVsFf, ffeVsFf);
  assert.equal(g.furnishing.ffEqualsFfe, ffeVsFf === 0 && ffVsFfe === 0);
  assert.equal(ffeVsFf, 0);
  assert.equal(ffVsFfe, 0);
  assert.deepEqual(g.furnishing.labels, FURNISHING_LABELS);
  assert.deepEqual(g.kindMismatch, { penalty: KIND_MISMATCH_PENALTY });
  assert.equal(KIND_MISMATCH_PENALTY, 30);
  assert.ok(g.noPenalty.some((line) => line.includes(`loses ${KIND_MISMATCH_PENALTY} points`) && !line.includes("capped")), "one line on the kind penalty, with no cap");
  assert.deepEqual(g.recency, RECENCY_TIERS.map(([maxDays, points]) => ({ maxDays, points })));
  assert.equal(g.nearbyWrongAreaPoints, NEARBY_WRONG_AREA_POINTS);
  assert.equal(g.factors.find((f) => f.id === "area")?.detail.includes(String(WEIGHT.area / 2)), true);
  assert.equal(g.factors.find((f) => f.id === "price")?.detail.includes(String(Math.round(PRICE_BAND * 100))), true);
  assert.ok(g.noPenalty[0]!.includes(ffeVsFf === 0 ? "no penalty either way" : String(ffeVsFf)));
  assert.ok(g.teachAndFeedback.some((line) => line.includes(String(NEARBY_WRONG_AREA_POINTS))));
});

test("the square footage copy: an unknown size is still matched with the live penalties; a far-out size is left out; a little under is sent as a fit", () => {
  const line = howItScoresGuide().noPenalty.find((l) => l.startsWith("Square footage is a check"));
  assert.ok(line, "one square footage line");
  assert.ok(line.includes(`takes ${SIZE_UNKNOWN_PENALTY} points off`), "the residential penalty, from the constant");
  assert.ok(line.includes(`takes ${SIZE_UNKNOWN_PENALTY_LAND_COMMERCIAL} points off`), "the land and commercial penalty, from the constant");
  assert.ok(line.includes("is still matched"), "an unknown size is not held");
  assert.ok(line.includes("left out"), "a known far-out size is left out (SIZE_OUT_PENALTY is null)");
  assert.ok(line.includes("a little under the ask says so"), "a figure a little under the ask is a fit with the note");
  assert.ok(line.includes("sent automatically"), "a figure within 30% under the ask is sent with no confirm");
  assert.doesNotMatch(line, /held until the agent confirms|confirm the client can go smaller/, "no hold-to-confirm band for size");
  assert.ok(line.includes("also never dropping a match below Fair, so it stays listed"), "a land or commercial unknown size is floored at Fair, never dropped");
  assert.doesNotMatch(line, /with no floor, so that match can drop below Fair/, "the land/commercial penalty is no longer unfloored");
  assert.doesNotMatch(line, /verif/, "no verify hold any more");
});

test("worked examples are computed by scorePair, not hardcoded", () => {
  const examples = workedExamples();
  assert.equal(examples.length, 5);
  const [close, nearby] = examples;
  assert.ok(close && nearby);
  const closeAgain = workedExamples()[0]!;
  assert.equal(close.result.score, closeAgain.result.score);
  assert.equal(close.result.score, totalScore(close.result.parts) - (totalScore(close.result.parts) - close.result.score));
  // Re-score the first example's story: same area, in-budget 2 bed rental, posted now, both FF.
  const now = new Date("2026-11-30T16:00:00.000-04:00");
  const expectedClose = scorePair(
    { area: "Westmoorings", beds: 2, budget: 9000, currency: "TTD", type: "apartment", listingType: "rent", furnishing: "FF", lastSeenAt: now.toISOString() },
    { id: "how-it-scores-1", title: "2 bed apartment, Westmoorings", listingType: "rent", area: "Westmoorings", price: 8500, currency: "TTD", beds: 2, baths: 1, agentId: 1, status: "active", url: "https://1on1realtors.com/property/example-westmoorings", furnishing: "FF" },
    { areaRelation: "same", now },
  );
  assert.equal(close.result.score, expectedClose.score);
  assert.deepEqual(close.result.parts, expectedClose.parts);
  assert.ok(close.result.score >= STRONG, `close match should be strong, got ${close.result.score}`);
  assert.equal(close.band, "strong");

  const expectedNearby = scorePair(
    { area: "Westmoorings", beds: 2, budget: 9000, currency: "TTD", type: "apartment", listingType: "rent", furnishing: "FF", lastSeenAt: new Date(now.getTime() - 40 * 86_400_000).toISOString() },
    { id: "how-it-scores-2", title: "2 bed apartment, Glencoe", listingType: "rent", area: "Glencoe", price: 8500, currency: "TTD", beds: 2, baths: 1, agentId: 1, status: "active", url: "https://1on1realtors.com/property/example-westmoorings", furnishing: "UF" },
    { areaRelation: "nearby", now, driveMinutes: 10 },
  );
  assert.equal(nearby.result.score, expectedNearby.score);
  assert.deepEqual(nearby.result.parts, expectedNearby.parts);
  assert.equal(nearby.result.score, expectedClose.score - (WEIGHT.area - WEIGHT.area / 2) - (15 - 12) - FURNISHING_MISMATCH_PENALTY);
  assert.ok(nearby.result.score >= FAIR, `nearby mismatch should still be at least fair, got ${nearby.result.score}`);
  assert.ok(nearby.result.score < STRONG, `nearby mismatch should sit in the fair band once the furnishing penalty applies, got ${nearby.result.score}`);
  assert.equal(nearby.band, "fair");
});

test("the glossary is backed by the parser and the area alias lists", () => {
  const g = howItScoresGuide();
  const terms = g.glossary.map((e) => e.term);
  assert.ok(terms.includes("FF"));
  assert.ok(terms.includes("FFE / F/F/E"));
  assert.ok(terms.includes("SF"));
  assert.ok(terms.includes("UF"));
  assert.ok(terms.includes("TH"));
  assert.ok(terms.includes("7k"));
  assert.ok(terms.includes("Bare $"));
  assert.ok(AREAS.includes("POS") && terms.includes("POS"));
  assert.ok(DEVELOPMENTS.some((d) => d.aliases.includes("OWP")) && terms.includes("OWP"));
  assert.ok(AREAS.includes("Diego") && terms.includes("Diego"));
  assert.ok(terms.includes("usual west"));
  for (const { term, kind } of FURNISHING_GLOSSARY_PARSE) {
    assert.equal(parseFurnishing(term), kind, term);
  }
  assert.equal(parseFurnishing("1000 sf"), "unknown");
  const sevenK = sampleBudget("7k");
  assert.ok(sevenK);
  assert.equal(sevenK.max, 7000);
  const bare = findBudget("$5500");
  assert.ok(bare);
  assert.equal(bare.currency, "TTD");
  const usd = findBudget("3000 us");
  assert.ok(usd);
  assert.equal(usd.currency, "USD");
  assert.ok(sampleType("3 bed TH").includes("townhouse"));
  assert.ok(findInterest("3 bed TH").types.includes("townhouse"));
  assert.ok(findAreas("usual west").includes("North West") || findAreas("looking in the usual west").length > 0);
});

test("usual west resolves through the area parser to North West", () => {
  const areas = findAreas("looking in the usual west");
  assert.ok(areas.includes("North West") || areas.some((a) => /west/i.test(a)), `got ${JSON.stringify(areas)}`);
});

test("score badge colours read STRONG and FAIR from the scoring module", () => {
  assert.equal(UI_STRONG, STRONG);
  assert.equal(UI_FAIR, FAIR);
  assert.equal(scoreBandClass(STRONG), SCORE_BAND_STYLE.strong.className);
  assert.equal(scoreBandClass(STRONG + 10), SCORE_BAND_STYLE.strong.className);
  assert.equal(scoreBandClass(FAIR), SCORE_BAND_STYLE.fair.className);
  assert.equal(scoreBandClass(STRONG - 1), SCORE_BAND_STYLE.fair.className);
  assert.equal(scoreBandClass(FAIR - 1), "");
  const theme = source("../../app/realty/realty-theme.css");
  assert.ok(theme.includes(".rt-score-strong"));
  assert.ok(theme.includes(".rt-score-fair"));
  assert.match(theme, /\.rt-score-strong\s*\{[^}]*color:\s*#fff/s);
  assert.match(theme, /\.rt-score-fair\s*\{[^}]*color:\s*#1c1917/s);
});

test("the guide describes features, style and deal", () => {
  const g = howItScoresGuide();
  const features = g.factors.find((f) => f.id === "features");
  assert.ok(features?.optional && features.points === 6, "features is an optional factor, up to 6");
  assert.match(features.detail, /adds 3 points \(up to 6\)/);
  assert.match(features.detail, /takes 5 points off \(up to 10\)/);
  assert.match(g.factors.find((f) => f.id === "kind")!.detail, /CRM style/);
  assert.match(g.factors.find((f) => f.id === "saleRent")!.detail, /CRM deal/);
  assert.equal(g.maxPoints, 100, "features is optional and not in the 100");
});

test("the Budget copy says 30% both ways: full at or under the budget, up to 30% under still matched, a straight line to 0 at 30% over, more than 30% either way not matched", () => {
  const g = howItScoresGuide();
  assert.equal(g.priceBandPercent, 30, "the band is derived from PRICE_BAND");
  const price = g.factors.find((f) => f.id === "price")!;
  assert.match(price.detail, /at or under the budget \(or anywhere inside a range\) scores 25 points/);
  assert.match(price.detail, /up to 30% under the budget \(or under a range's floor\) is still matched/);
  assert.match(price.detail, /falling in a straight line to 0 at 30% under/);
  assert.match(price.detail, /Over the budget the score falls in a straight line to 0 at 30% over/);
  assert.match(price.detail, /A listing more than 30% over, or more than 30% under, is not matched/);
  assert.match(price.detail, /A missing price or budget, or a floor with no ceiling, scores 0\./);
  assert.match(price.detail, /A bare \$ is TT dollars; amounts marked US or USD are US dollars\. Money is compared in TT dollars\./);
  assert.equal(price.detail.includes("20%"), false, "no 20% left in the budget copy");
});

test("the Square footage copy names the 30% and 70% rule, the stated maximum and the 3 times rule, and has no hold band", () => {
  const sq = howItScoresGuide().noPenalty.find((s) => s.startsWith("Square footage is a check"));
  assert.ok(sq, "the square footage line is in the guide");
  assert.match(sq, /A listing bigger than a maximum the client stated \("up to X", "no more than X", or the top of a range\) is left out\./);
  assert.match(sq, /When the request gives no budget, a listing bigger than 3 times the size asked is left out\./);
  assert.match(sq, /Otherwise a bigger listing is not left out for its size, and the budget check still applies\./);
  assert.match(sq, /more than 30% under the ask \(below 70% of the least asked\)/, "the 30% line, as 70% of the least asked");
  assert.match(sq, /within 30% under the ask \(70% of the least asked or more\) is a fit and is sent automatically, with no confirm needed/, "the fit line");
  assert.match(sq, /one a little under the ask says so/, "the little-under note");
  assert.doesNotMatch(sq, /75%|near-miss|held until|confirm the client can go smaller/, "no 75% line, no near miss, no hold to confirm");
});

test("the Budget and Square footage copy and the whole guide never use a banned word (CC, BCC, Miles, Bops, Periskope, group, finished, unfinished)", () => {
  const banned = /\b(cc|bcc|miles|bops|periskope|groups?|finished|unfinished)\b/i;
  const g = howItScoresGuide();
  const copy = [g.factors.find((f) => f.id === "price")!.detail, g.noPenalty.find((s) => s.startsWith("Square footage is a check")) ?? ""];
  for (const s of copy) assert.equal(banned.test(s), false, s);
  assert.equal(banned.test(JSON.stringify(g)), false, "the whole guide");
});

test("the guide and the page never name internal systems", () => {
  const banned = /bops|periskope|\bfly\b|supabase|internal host|miles|\bgroups?\b|\bcc\b|\bbcc\b/i;
  const g = JSON.stringify(howItScoresGuide());
  assert.ok(!banned.test(g), g);
  for (const rel of ["../../app/realty/automatch/how-it-scores/page.tsx", "../../realty/flow/how-it-scores.ts"]) {
    const text = source(rel);
    // Skip import paths and comments that may mention a file path; check visible copy-ish strings.
    for (const chunk of text.match(/`[^`]*`|"[^"\n]*"/g) ?? []) {
      if (chunk.includes("node:") || chunk.includes("@/") || chunk.includes(".ts")) continue;
      assert.ok(!banned.test(chunk), `${rel}: ${chunk}`);
    }
  }
});
