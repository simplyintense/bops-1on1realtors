import { bandOf } from "@/realty/flow/automatch.ts";
import { scoreBandClass } from "./score-band.ts";

export { FAIR, STRONG, SCORE_BAND_STYLE, scoreBandClass, scoreBandLabel } from "./score-band.ts";

export function ScoreBadge({ score, size = "sm" }: { score: number; size?: "sm" | "lg" }) {
  const color = scoreBandClass(score);
  const classes = ["rt-score-badge", size === "lg" ? "rt-score-badge-lg" : "", color].filter(Boolean).join(" ");
  return (
    <span className={classes} data-score={score} data-band={bandOf(score) ?? "hidden"}>
      {score}
    </span>
  );
}
