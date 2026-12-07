import assert from "node:assert/strict";
/// <reference path="../node/node-sqlite.d.ts" />
import { appendFileSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { yieldToEventLoop, singleFlight } from "../node/event-loop.ts";
import { INTAKE_GROUPS } from "../node/periskope-backfill.ts";
import { setConsent } from "../node/periskope-intake.ts";
import { pollOnce } from "../node/periskope-poll.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { syncFromJsonl, syncFromJsonlAsync } from "../node/search-store.ts";
import type { PostRecord } from "../flow/periskope.ts";

// Invented data only: made-up agents, 555-style numbers, invented listings.
const NOW = new Date("2026-11-14T15:00:00.000Z");
const FIRST = INTAKE_GROUPS[0];

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

/* ---------------- the overlap guard ---------------- */

test("singleFlight skips a call made while the previous one is still running, and runs again once it ends", async () => {
  let started = 0;
  let skipped = 0;
  let release: () => void = () => {};
  const guarded = singleFlight(
    () => {
      started++;
      return new Promise<void>((r) => (release = r));
    },
    () => skipped++,
  );
  const first = guarded();
  assert.equal(await guarded(), false, "second call while running is skipped");
  assert.equal(await guarded(), false);
  assert.deepEqual({ started, skipped }, { started: 1, skipped: 2 });
  release();
  assert.equal(await first, true);
  const again = guarded();
  assert.equal(started, 2, "a finished job lets the next tick run");
  release();
  await again;
});

test("singleFlight releases the guard when the job throws", async () => {
  let calls = 0;
  const guarded = singleFlight(async () => {
    calls++;
    throw new Error("boom");
  });
  await assert.rejects(guarded(), /boom/);
  await assert.rejects(guarded(), /boom/);
  assert.equal(calls, 2);
});

/* ---------------- the parsed-rows cache ---------------- */

function postRow(i: number, over: Partial<PostRecord> = {}): PostRecord {
  return {
    messageId: `cache-msg-${i}`,
    chatId: "chat-a@g.us",
    groupName: "Test Group A",
    sentAt: `2026-11-02T12:${String(i % 60).padStart(2, "0")}:00.000Z`,
    category: "listing_for_sale",
    cobroke: false,
    senderPhone: `+186855502${String(i).padStart(2, "0")}`,
    senderName: "Test Agent",
    firm: null,
    area: "Maraval",
    development: null,
    price: 2_000_000 + i,
    currency: "TTD",
    beds: 3,
    baths: 2,
    type: "house",
    listingType: "sale",
    intent: "buy",
    propertyClass: "sale",
    notes: null,
    originalText: `Three bed house number ${i} in Maraval for sale`,
    ...over,
  } as PostRecord;
}

test("a post stored after posts() was read is seen by the very next read (the cache never goes stale)", () => {
  const root = mkdtempSync(join(tmpdir(), "poll-cache-"));
  const store = new PeriskopeStore(root);
  assert.equal(store.upsertPost(postRow(1)), "added");
  assert.equal(store.posts().length, 1);
  assert.equal(store.post("cache-msg-1")?.price, 2_000_001);
  // The same instance, another instance (as the poll and a webhook each make one), and a plain append by another process.
  assert.equal(store.upsertPost(postRow(2)), "added");
  assert.equal(new PeriskopeStore(root).posts().length, 2);
  appendFileSync(join(root, "posts.jsonl"), `${JSON.stringify(postRow(3))}\n`);
  assert.deepEqual(store.posts().map((p) => p.messageId), ["cache-msg-1", "cache-msg-2", "cache-msg-3"]);
  // A rewrite that keeps the size (one digit changed) is seen too.
  const same = JSON.stringify(postRow(3)).replace("2000003", "2000004");
  assert.equal(same.length, JSON.stringify(postRow(3)).length);
  const lines = ["cache-msg-1", "cache-msg-2"].map((id) => JSON.stringify(store.post(id)));
  writeFileSync(join(root, "posts.jsonl"), `${lines.join("\n")}\n${same}\n`);
  assert.equal(store.post("cache-msg-3")?.price, 2_000_004);
  // seen.jsonl, supply and demand are cached the same way.
  store.markSeen({ id: "a", senderPhone: null, kind: "other", at: "2026-11-14T00:00:00.000Z" });
  assert.equal(store.isSeen("a"), true);
  store.markSeen({ id: "b", senderPhone: null, kind: "other", at: "2026-11-14T00:00:00.000Z" });
  assert.equal(store.isSeen("b"), true);
  assert.equal(store.supply().length, 2, "supply holds the two posts stored through the store");
  store.upsertPost(postRow(4));
  assert.equal(store.supply().length, 3);
});

test("a settled file is parsed once, not on every read; a file that has just been written is always read afresh", () => {
  const root = mkdtempSync(join(tmpdir(), "poll-cache-"));
  const store = new PeriskopeStore(root);
  for (let i = 1; i <= 3; i++) store.upsertPost(postRow(i));
  const file = join(root, "posts.jsonl");
  const realParse = JSON.parse;
  let parses = 0;
  JSON.parse = ((text: string, reviver?: (k: string, v: unknown) => unknown) => {
    parses++;
    return realParse(text, reviver);
  }) as typeof JSON.parse;
  try {
    // Just written: every read parses (the clock's step could hide a same-size edit).
    store.posts();
    store.posts();
    assert.equal(parses, 6, "3 rows read twice, nothing cached yet");
    // Settled (older than the racy window): one parse serves the following reads.
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    parses = 0;
    store.posts();
    store.posts();
    store.post("cache-msg-2");
    assert.equal(parses, 3, "parsed once for three reads");
    // A change is still seen at once.
    appendFileSync(file, `${JSON.stringify(postRow(4))}\n`);
    assert.equal(store.posts().length, 4);
  } finally {
    JSON.parse = realParse;
  }
});

test("the rows a read returns are the caller's own array: editing it does not change the next read", () => {
  const root = mkdtempSync(join(tmpdir(), "poll-cache-"));
  const store = new PeriskopeStore(root);
  store.upsertPost(postRow(1));
  store.upsertPost(postRow(2));
  const first = store.posts();
  first.pop();
  first.push(postRow(9));
  assert.deepEqual(store.posts().map((p) => p.messageId), ["cache-msg-1", "cache-msg-2"]);
});

test("a row removed or patched through the store is gone or changed on the next read", () => {
  const root = mkdtempSync(join(tmpdir(), "poll-cache-"));
  const store = new PeriskopeStore(root);
  store.upsertPost(postRow(1));
  store.upsertPost(postRow(2));
  assert.equal(store.posts().length, 2);
  store.removeWhere<PostRecord>("posts", (p) => p.messageId === "cache-msg-1");
  assert.deepEqual(store.posts().map((p) => p.messageId), ["cache-msg-2"]);
  store.patchPosts(new Map([["cache-msg-2", { senderName: "Renamed" }]]));
  assert.equal(store.post("cache-msg-2")?.senderName, "Renamed");
});

/* ---------------- an unchanged message changes no file, so the index short-circuits ---------------- */

const stamp = (f: string) => {
  const s = statSync(f);
  return `${s.ino}:${s.size}:${s.mtimeMs}`;
};

test("storing a post that is already stored leaves supply and demand untouched, and the search index does not rebuild", () => {
  const root = mkdtempSync(join(tmpdir(), "poll-short-"));
  const store = new PeriskopeStore(root);
  store.upsertPost(postRow(1));
  store.upsertPost(postRow(2, { category: "buyer_request", set: "demand", listingType: "sale", intent: "buy" } as Partial<PostRecord>));
  const built = syncFromJsonl(root);
  assert.equal(built.rebuilt, true);
  assert.equal(syncFromJsonl(root).rebuilt, false, "nothing changed since the build");

  const before = { supply: stamp(join(root, "supply.jsonl")), demand: stamp(join(root, "demand.jsonl")) };
  // The poll sees both messages again.
  assert.equal(store.upsertPost(postRow(1)), "unchanged");
  assert.equal(store.upsertPost(postRow(2, { category: "buyer_request", set: "demand", listingType: "sale", intent: "buy" } as Partial<PostRecord>)), "unchanged");
  assert.deepEqual({ supply: stamp(join(root, "supply.jsonl")), demand: stamp(join(root, "demand.jsonl")) }, before, "no file was rewritten");
  assert.equal(syncFromJsonl(root).rebuilt, false, "so the index is still current");

  // A genuinely new post still rebuilds it, and a changed row is still written.
  store.upsertPost(postRow(3));
  const after = syncFromJsonl(root);
  assert.equal(after.rebuilt, true);
  assert.equal(after.supply, built.supply + 1);
  const upserted = (store as unknown as { upsertSet(c: "supply", r: PostRecord): void });
  const old = stamp(join(root, "supply.jsonl"));
  upserted.upsertSet("supply", { ...postRow(1), price: 1 } as PostRecord);
  assert.notEqual(stamp(join(root, "supply.jsonl")), old, "a row that really changed is rewritten");
  assert.equal(store.supply().find((p) => p.messageId === "cache-msg-1")?.price, 1);
});

/* ---------------- the async sync lets the event loop run, and gives the same result ---------------- */

function dump(root: string): Record<string, string> {
  const db = new DatabaseSync(join(root, "search.db"));
  const out: Record<string, string> = {};
  for (const t of ["supply", "demand", "needs_explanation", "people", "record_groups", "search_text"]) out[t] = JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
  db.close();
  return out;
}

function bigStore(n: number): { a: string; b: string } {
  const mk = () => {
    const root = mkdtempSync(join(tmpdir(), "poll-sync-"));
    const store = new PeriskopeStore(root);
    for (let i = 0; i < n; i++) {
      store.upsertPost(postRow(i, { senderPhone: `+18685551${String(i % 40).padStart(3, "0")}`, originalText: `House ${i % 70} in Maraval, ${i % 5} bed, price ${i}` }));
    }
    for (let i = 0; i < 40; i++) store.upsertPost(postRow(1000 + i, { category: "buyer_request", set: "demand", intent: "buy", originalText: `Looking for a house in Maraval budget ${i}` } as Partial<PostRecord>));
    return root;
  };
  return { a: mk(), b: mk() };
}

test("syncFromJsonlAsync gives the same index as syncFromJsonl, and the event loop runs while it works", async () => {
  const { a, b } = bigStore(260);
  const sync = syncFromJsonl(a);
  let turns = 0;
  let stop = false;
  const spin = () => {
    turns++;
    if (!stop) setImmediate(spin);
  };
  setImmediate(spin);
  const asyncResult = await syncFromJsonlAsync(b);
  stop = true;
  assert.ok(turns >= 3, `the event loop turned ${turns} times during the rebuild`);
  assert.deepEqual({ ...asyncResult }, { ...sync });
  assert.deepEqual(dump(b), dump(a));
  assert.equal((await syncFromJsonlAsync(b)).rebuilt, false, "an index that is current is returned as is");
});

/* ---------------- the poll itself ---------------- */

function world() {
  const root = mkdtempSync(join(tmpdir(), "periskope-poll-block-"));
  const env = {
    PERISKOPE_ALLOWED_GROUPS: INTAKE_GROUPS.map((g) => g.chatName).join("|"),
    PERISKOPE_ALLOWED_CHAT_IDS: INTAKE_GROUPS.map((g) => g.chatId).join("|"),
  };
  return { root, env };
}

const msg = (i: number) => ({
  message_id: `poll-block-${i}`,
  chat_id: FIRST.chatId,
  sender_phone: `1868555${String(1000 + i)}`,
  author: `1868555${String(1000 + i)}`,
  from_me: false,
  body: i % 2 ? `Looking for a ${1 + (i % 4)} bed apartment in West Hills, budget ${1_000_000 + i}` : `House ${i} for sale in Maraval, ${2 + (i % 3)} bed, 2.5m`,
  message_type: "chat",
  has_media: false,
  timestamp: `2026-11-14T14:${String(10 + i).padStart(2, "0")}:00.000Z`,
});

test("a poll lets the event loop run between messages; a repeat poll rewrites nothing and does not rebuild the index; a new message is seen next poll", async () => {
  const w = world();
  let messages = Array.from({ length: 24 }, (_, i) => i).map(msg);
  const fetcher = async (url: string) => (url.includes("/messages") ? { status: 200, body: { messages } } : { status: 200, body: { members: {} } });
  for (const g of INTAKE_GROUPS) {
    await setConsent({ chatId: g.chatId, groupName: g.chatName, noticeWaivedAt: "2026-11-14T13:39:00.000Z", noticeWaivedBy: "owner", adminOkAt: "2026-11-14T13:39:00.000Z", adminOkBy: "Miles Abraham" }, { root: w.root, env: w.env, now: () => NOW });
  }
  const run = () => pollOnce({ root: w.root, env: w.env, apiKey: "test-key", now: () => NOW, fetcher, crm: null });

  let turns = 0;
  let stop = false;
  const spin = () => {
    turns++;
    if (!stop) setImmediate(spin);
  };
  setImmediate(spin);
  const first = await run();
  stop = true;
  await tick();
  assert.ok(turns >= messages.length, `the event loop turned ${turns} times during a poll of ${messages.length} messages`);
  assert.equal(first.ok, true);
  assert.equal(first.added, messages.length);
  assert.equal(first.searchSync?.ok && first.searchSync.counts.rebuilt, true, "new posts rebuild the index");

  const files = ["supply.jsonl", "demand.jsonl"].map((f) => join(w.root, f));
  const before = files.map(stamp);
  const second = await run();
  assert.equal(second.added, 0);
  assert.deepEqual(files.map(stamp), before, "an unchanged poll rewrites neither supply nor demand");
  assert.equal(second.searchSync?.ok && second.searchSync.counts.rebuilt, false, "so the search index is not rebuilt for it");

  messages = [...messages, msg(24)];
  const third = await run();
  assert.equal(third.added, 1, "a message that arrived after the first reads is seen by the next poll");
  assert.equal(new PeriskopeStore(w.root).posts().length, messages.length);
  assert.equal(third.searchSync?.ok && third.searchSync.counts.rebuilt, true);
});

test("yieldToEventLoop lets a pending timer callback run", async () => {
  let ran = false;
  setTimeout(() => (ran = true), 0);
  await new Promise((r) => setTimeout(r, 2));
  await yieldToEventLoop();
  assert.equal(ran, true);
});
