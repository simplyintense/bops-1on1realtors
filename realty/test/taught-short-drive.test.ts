import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseAreaTeachFile, SHORT_DRIVE_MINUTES, taughtVerdict, type TaughtAreas } from "../flow/taught-areas.ts";

/**
 * A short drive is nearby across the old market line. The taught rule was "same market and at most 15 minutes", so San Juan (Port
 * of Spain market) and Valsayn (East-West Corridor) were apart at 9 minutes, and a client asking for San Juan or El Socorro never met
 * a Valsayn listing. Uses the real research file; invented requests only.
 */

const taught = (): TaughtAreas => parseAreaTeachFile(JSON.parse(readFileSync(new URL("../data/area-nearby-ai-maps.json", import.meta.url).pathname, "utf8")));

test("San Juan and El Socorro are nearby Valsayn (9 minutes), though the old market line runs between them", () => {
  const t = taught();
  assert.deepEqual(taughtVerdict(t, "San Juan", "Valsayn"), { tier: "nearby", minutes: 8.9, km: 7 });
  assert.deepEqual(taughtVerdict(t, "Valsayn", "El Socorro"), { tier: "nearby", minutes: 9, km: 7 });
});

test("across the market line only a drive of SHORT_DRIVE_MINUTES or less is nearby", () => {
  const t = taught();
  assert.equal(SHORT_DRIVE_MINUTES, 10);
  assert.equal(taughtVerdict(t, "Santa Cruz", "Valsayn")?.tier, "apart", "21 minutes");
  assert.equal(taughtVerdict(t, "St. Clair", "Valsayn")?.tier, "apart", "16 minutes");
  assert.equal(taughtVerdict(t, "El Socorro", "Trincity")?.tier, "apart", "13.5 minutes across the line");
  assert.equal(taughtVerdict(t, "San Juan", "Arima")?.tier, "apart", "Arima is a long drive from San Juan");
});

test("pairs the file already calls nearby are unchanged, and a place that is not taught is left to the other rules", () => {
  const t = taught();
  assert.equal(taughtVerdict(t, "San Juan", "Santa Cruz")?.tier, "nearby");
  assert.equal(taughtVerdict(t, "Valsayn", "Tunapuna")?.tier, "nearby");
  assert.equal(taughtVerdict(t, "San Juan", "Nowhere Invented"), null);
});
