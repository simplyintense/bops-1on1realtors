import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countsDiffLine,
  diffLines,
  diffSnapshots,
  exitCodeOf,
  isWouldAlert,
  parseSnapshot,
  snapshotOf,
  type DryRunRow,
} from "../flow/automatch-alert-dry-run.ts";

/**
 * The Auto-Match alert dry run's pure part (flow/automatch-alert-dry-run.ts). Invented listings and people only: made-up ids, titles
 * and 555-style numbers. Nothing here sends, writes or calls anything.
 */

const AT = "2026-12-03T10:00:00.000Z";

const row = (over: Partial<DryRunRow> & { askId?: string; postId?: string | null; listingId?: string } = {}): DryRunRow => {
  const { askId = "ask-1", postId = "req-aaa", listingId = "L-100", ...rest } = over;
  return {
    score: 82,
    band: "strong",
    reason: "same area, 2 beds, price 5% under",
    listingKey: "key-fallback",
    ask: { id: askId, postId },
    listing: { id: listingId, title: "Townhouse, Maraval" },
    areaRelation: "same",
    ...rest,
  };
};

test("a would-alert pair is strong, not held by the size gate, and not one of our agents' asks", () => {
  assert.equal(isWouldAlert(row()), true);
  assert.equal(isWouldAlert(row({ band: "fair", score: 60 })), false, "fair is never would-alert");
  assert.equal(isWouldAlert(row({ sizeHold: { kind: "flex" } })), false, "held");
  assert.equal(isWouldAlert(row({ ourAgent: true })), false, "our agent's own ask");
});

test("a new would-alert pair in the after run is flagged, and the exit code is 2", () => {
  const before = snapshotOf([row()], { strong: 1, fair: 0 }, AT);
  const after = snapshotOf([row(), row({ askId: "ask-2", postId: "req-bbb", listingId: "L-200", listing: { id: "L-200", title: "Apartment, St Ann's" } })], { strong: 2, fair: 0 }, AT);
  const d = diffSnapshots(before, after);
  assert.deepEqual(d.added.map((r) => r.key), ["req-bbb|L-200"]);
  assert.deepEqual(d.dropped, []);
  assert.equal(exitCodeOf(d), 2);
  assert.ok(diffLines(d).some((l) => l.startsWith("  + 82 · req-bbb|L-200 · Apartment, St Ann's")), "one line per new pair");
});

test("a dropped pair is listed, and dropping alone keeps the exit code at 0", () => {
  const before = snapshotOf([row(), row({ askId: "ask-2", postId: "req-bbb", listingId: "L-200" })], { strong: 2, fair: 0 }, AT);
  const after = snapshotOf([row()], { strong: 1, fair: 0 }, AT);
  const d = diffSnapshots(before, after);
  assert.deepEqual(d.dropped.map((r) => r.key), ["req-bbb|L-200"]);
  assert.deepEqual(d.added, []);
  assert.equal(exitCodeOf(d), 0);
  assert.ok(diffLines(d).some((l) => l.startsWith("  - 82 · req-bbb|L-200")), "one line per dropped pair");
  assert.equal(countsDiffLine(before.counts, after.counts), "strong 2 → 1, fair 0 → 0, held 0 → 0, emailable strong 2 → 1");
});

test("held pairs are never in the would-alert set, but they count as held", () => {
  const snap = snapshotOf([row({ sizeHold: { kind: "verify" } }), row({ askId: "ask-2", postId: "req-bbb", listingId: "L-200" })], { strong: 2, fair: 0 }, AT);
  assert.deepEqual(snap.wouldAlert.map((r) => r.key), ["req-bbb|L-200"]);
  assert.equal(snap.counts.held, 1);
  assert.equal(snap.counts.emailableStrong, 1);
});

test("a held pair that clears its hold shows as new; a pair that gets held shows as dropped", () => {
  const heldBefore = snapshotOf([row({ sizeHold: { kind: "flex" } })], { strong: 1, fair: 0 }, AT);
  const clear = snapshotOf([row()], { strong: 1, fair: 0 }, AT);
  assert.deepEqual(diffSnapshots(heldBefore, clear).added.map((r) => r.key), ["req-aaa|L-100"]);
  assert.equal(exitCodeOf(diffSnapshots(heldBefore, clear)), 2);
  assert.deepEqual(diffSnapshots(clear, heldBefore).dropped.map((r) => r.key), ["req-aaa|L-100"]);
  assert.equal(exitCodeOf(diffSnapshots(clear, heldBefore)), 0);
});

test("the exit code is 2 exactly when there are new would-alert pairs", () => {
  assert.equal(exitCodeOf({ added: [] }), 0);
  assert.equal(exitCodeOf({ added: [{ key: "k", requestId: "r", listingId: "l", score: 80, listingTitle: "t", areaRelation: null, reason: "" }] }), 2);
});

test("the snapshot holds no phone, email, sender name or message text, even when the row carries them", () => {
  const leaky = {
    ...row(),
    ask: { id: "ask-1", postId: "req-aaa", senderPhone: "+1 868 555 0100", senderName: "Test Person", originalText: "call 868 555 0199 or a@example.com" },
    listing: { id: "L-100", title: "Townhouse, Maraval", agentName: "Test Agent" },
  } as unknown as DryRunRow;
  const json = JSON.stringify(snapshotOf([leaky], { strong: 1, fair: 0 }, AT));
  for (const secret of ["555", "Test Person", "Test Agent", "example.com", "call"]) assert.ok(!json.includes(secret), `leaked ${secret}`);
  assert.ok(json.includes("req-aaa|L-100"));
});

test("the key is requestId|CRM listing id, the ask id stands in when the post id isn't known, and rows are sorted by key", () => {
  const snap = snapshotOf(
    [row({ askId: "ask-z", postId: null, listingId: "L-9" }), row({ postId: "req-aaa", listingId: "L-100" })],
    { strong: 2, fair: 0 },
    AT,
  );
  assert.deepEqual(snap.wouldAlert.map((r) => r.key), ["ask:ask-z|L-9", "req-aaa|L-100"]);
});

test("a snapshot round-trips through JSON; anything that isn't one is refused", () => {
  const snap = snapshotOf([row()], { strong: 1, fair: 3 }, AT);
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(snap))), snap);
  assert.throws(() => parseSnapshot({ hello: 1 }), /not an Auto-Match dry-run snapshot/);
  assert.throws(() => parseSnapshot(null), /not an Auto-Match dry-run snapshot/);
  assert.throws(() => parseSnapshot({ ...snap, version: 2 }), /not an Auto-Match dry-run snapshot/);
});
