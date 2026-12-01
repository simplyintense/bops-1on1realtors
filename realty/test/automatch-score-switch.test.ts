import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** The Auto-Match page's "Scores:" switch: a label, a red 75 and above pill and a yellow 50 and above pill, still on ?band. */
const PAGE = readFileSync(new URL("../../app/realty/automatch/page.tsx", import.meta.url), "utf8");
const THEME = readFileSync(new URL("../../app/realty/realty-theme.css", import.meta.url), "utf8");

test("the score switch is labelled Scores: before its two pills", () => {
  const nav = PAGE.slice(PAGE.indexOf('aria-label="Score bands"'), PAGE.indexOf("</nav>", PAGE.indexOf('aria-label="Score bands"')));
  assert.ok(nav.includes(">Scores:</span>"), "the label");
  assert.ok(nav.indexOf("Scores:") < nav.indexOf("rt-band-strong") && nav.indexOf("rt-band-strong") < nav.indexOf("rt-band-fair"), "label, then 75+, then 50+");
  assert.ok(nav.includes('className="rt-chip rt-band-strong" aria-pressed={!all}'), "75 and above is the default (no ?band)");
  assert.ok(nav.includes('className="rt-chip rt-band-fair" aria-pressed={all}'), "50 and above is ?band=all");
});

test("75 and above is red (white on solid red when on); 50 and above is yellow (dark on solid yellow when on)", () => {
  const rule = (sel: string) => THEME.match(new RegExp(sel.replace(/[.[\]"=]/g, "\\$&") + "\\s*\\{([^}]*)\\}"))?.[1] ?? "";
  assert.match(rule('.rt-chip.rt-band-strong[aria-pressed="true"]'), /background: #dc2626;[\s\S]*color: #fff;/);
  assert.match(rule('.rt-chip.rt-band-fair[aria-pressed="true"]'), /background: #fbbf24;[\s\S]*color: #1c1917;/);
  assert.match(rule(".rt-chip.rt-band-strong"), /background: #fee2e2;/, "off: a light red tint");
  assert.match(rule(".rt-chip.rt-band-fair"), /background: #fef3c7;/, "off: a light yellow tint");
});
