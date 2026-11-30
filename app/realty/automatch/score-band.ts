import { FAIR, STRONG, bandOf, type Band } from "../../../realty/flow/automatch.ts";

/**
 * The colour of an Auto-Match score badge: STRONG and above is red, FAIR up to STRONG-1 is amber
 * with dark text, below FAIR is unchanged (no badge colour). Thresholds are the live scoring constants.
 */

export type ScoreBandStyle = { className: string; label: string };

export const SCORE_BAND_STYLE: Record<"strong" | "fair", ScoreBandStyle> = {
  strong: { className: "rt-score-strong", label: "strong" },
  fair: { className: "rt-score-fair", label: "fair" },
};

export { FAIR, STRONG, bandOf };
export type { Band };

/** The colour class for a score, or "" below FAIR (leave the number uncoloured). */
export function scoreBandClass(score: number): string {
  const band = bandOf(score);
  return band ? SCORE_BAND_STYLE[band].className : "";
}

export function scoreBandLabel(score: number): string {
  if (score >= STRONG) return `${STRONG} and above`;
  if (score >= FAIR) return `${FAIR} to ${STRONG - 1}`;
  return `below ${FAIR}`;
}
