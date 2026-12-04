import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { ALERT_REPLY_FOOTER } from "../flow/automatch-alert-reply.ts";
import { BASELINE_CONFIRM, TEST_ALERT_TO, alertReplyTo, buildTestAutoMatchAlert } from "../flow/automatch-alert.ts";
import type { CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import { emailable } from "../flow/size-gate.ts";
import type { Listing } from "../flow/source.ts";
import { automatchRun } from "../node/automatch.ts";
import { loadAutoMatchAlerts, sendBaselineAutoMatchAlerts, sendTestAutoMatchAlert, syncAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";

/**
 * Every Auto-Match alert whose footer invites an outcome reply goes out with its tokenized Reply-To (am+<token>@reply.…), on every
 * send path, or it is not sent at all. Invented people, listings and 555 numbers only. The fetch is a recording fake: nothing reaches
 * a network, and the reply secret and Resend key are fakes.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const DANA = "dana@1on1.example"; // agent 7: holds both listings
const EVE = "eve@1on1.example"; // agent 8: holds none
const FAKE_KEY = "re_test_fake_key_only";
const REPLY_SECRET = "reply-secret-for-tests-only";
const GATE = { BOPS_LOGIN_GATE: "google", BOPS_GATE_SECRET: "x".repeat(40), BOPS_ALLOWED_EMAILS: "@1on1.example", GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret", BOPS_PUBLIC_URL: "https://bops.example", BOPS_OWNER_EMAILS: "owner@1on1.example" };
/** Receiving on, with a secret. */
const REPLY_ON = { AUTOMATCH_ALERT_REPLY_ENABLED: "1", AUTOMATCH_ALERT_REPLY_SECRET: REPLY_SECRET };
/** Live sending on, existing backlog allowed, a fake Resend key. */
const SENDING = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", AUTOMATCH_ALERT_SEND_EXISTING: "1", RESEND_API_KEY: FAKE_KEY };
const TOKENIZED = /^am\+[0-9a-f]{40}@reply\./;

const AREAS = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }]);
const AGENTS: SeamAgent[] = [
  { id: 7, name: "Dana Holder", email: DANA, phone: null },
  { id: 8, name: "Eve Tester", email: EVE, phone: null },
];
const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "dana-flat",
  title: "Dana flat, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9_000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: 7,
  status: "active",
  url: "https://1on1realtors.com/property/dana-flat",
  propertyKind: "rental",
  ...over,
});
const LISTINGS = [LISTING(), LISTING({ id: "dana-flat-two", title: "Dana flat two, Westmoorings", url: "https://1on1realtors.com/property/dana-flat-two" })];

const seamOf = (listings: Listing[]): CrmSeam => ({
  connected: true,
  async listings() {
    return { status: "ok", listings };
  },
  async agents() {
    return AGENTS;
  },
});

const ASK_TEXT = "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000";
type Ask = { messageId: string; senderPhone: string; originalText: string; price?: number; beds?: number | null };
const ASKS: Ask[] = [
  { messageId: "msg-reply-to-1", senderPhone: "+18685550199", originalText: ASK_TEXT, price: 9_000 },
  { messageId: "msg-reply-to-2", senderPhone: "+18685550198", originalText: ASK_TEXT, price: 9_000 },
];
/**
 * No budget and no bed count: scores in the fair band (a softer-email candidate). With a bed count and no budget the same pair
 * scores 75, which is strong.
 */
const SOFT_ASKS: Ask[] = [
  { messageId: "msg-reply-to-soft-1", senderPhone: "+18685550199", originalText: "Looking to rent a flat in Westmoorings", beds: null },
  { messageId: "msg-reply-to-soft-2", senderPhone: "+18685550198", originalText: "Looking to rent a flat in Westmoorings", beds: null },
];

/** A store with the given asks (one demand line each). A price is optional: without one the ask is a softer-email candidate. */
function seedRoot(asks: Ask[]): string {
  const root = mkdtempSync(join(tmpdir(), "alert-reply-to-"));
  writeFileSync(
    join(root, "demand.jsonl"),
    asks
      .map((a) =>
        JSON.stringify({
          messageId: a.messageId,
          chatId: "chat-reply-to@g.us",
          groupName: "Test Group A",
          sentAt: ago(1),
          category: "buyer_request",
          senderPhone: a.senderPhone,
          senderName: "Test Renter",
          area: "Westmoorings",
          ...(a.beds === null ? {} : { beds: a.beds ?? 2 }),
          type: "apartment",
          listingType: "rent",
          currency: "TTD",
          ...(a.price != null ? { price: a.price } : {}),
          originalText: a.originalText,
        }),
      )
      .join("\n") + "\n",
  );
  return root;
}

const runPairs = async (root: string, listings: Listing[] = LISTINGS) => (await automatchRun({ env: GATE, root, seam: seamOf(listings), areas: AREAS, now: NOW })).result.pairs;

/** Record every current pair as suppressed, so the one-shot baseline picks them up (the state a flag-off run leaves behind). */
async function seedSuppressed(root: string, listings: Listing[] = LISTINGS): Promise<number> {
  const pairs = emailable(await runPairs(root, listings));
  assert.ok(pairs.length > 0, "there are pairs to seed");
  new PeriskopeStore(root).recordAutomatchAlertSent(
    pairs.map((p) => ({ requestId: p.ask.postId as string, listingKey: p.listingKey, at: NOW.toISOString(), kind: "suppressed" as const })),
  );
  return pairs.length;
}

type Sent = { to: string[]; cc?: string[]; subject: string; text: string; reply_to?: string };

/** A recording fake transport: every body is kept, and each send succeeds. */
function recorder(): { fetch: SendFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    sent.push(JSON.parse(String(init.body ?? "{}")) as Sent);
    return new Response(JSON.stringify({ id: `test-send-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

/** Collect console.error lines for one call (only the lines, not the values). */
async function captureErrors<T>(fn: () => Promise<T>): Promise<{ value: T; errors: string[] }> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    return { value: await fn(), errors };
  } finally {
    console.error = original;
  }
}

const sentLogCount = (root: string) => new PeriskopeStore(root).automatchAlertSentRows().filter((r) => r.kind === "sent").length;

test("(a) baseline with receiving on and a secret: every send carries the tokenized Reply-To and the outcome footer, and none uses admin@", async () => {
  const root = seedRoot(ASKS);
  const n = await seedSuppressed(root);
  const env = { ...GATE, RESEND_API_KEY: FAKE_KEY, ...REPLY_ON };
  const m = recorder();
  const r = await sendBaselineAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW, fetch: m.fetch, confirm: BASELINE_CONFIRM });
  assert.equal(r.error, undefined);
  assert.equal(r.failed, 0);
  assert.equal(r.sent, n);
  assert.equal(m.sent.length, n);
  for (const s of m.sent) {
    assert.match(s.reply_to ?? "", TOKENIZED, "a tokenized Reply-To");
    assert.doesNotMatch(s.reply_to ?? "", /admin@/);
    assert.ok(s.text.includes(ALERT_REPLY_FOOTER), "the outcome footer is in the body");
  }
  assert.equal(sentLogCount(root), n, "each send is recorded as sent once");
});

test("(b) baseline with receiving on and the secret blank: nothing is sent, failed = the alerts, no sent row, one loud line", async () => {
  const root = seedRoot(ASKS);
  const n = await seedSuppressed(root);
  const env = { ...GATE, RESEND_API_KEY: FAKE_KEY, ...REPLY_ON, AUTOMATCH_ALERT_REPLY_SECRET: "   " };
  const before = new PeriskopeStore(root).automatchAlertSentRows().length;
  const m = recorder();
  const { value: r, errors } = await captureErrors(() => sendBaselineAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW, fetch: m.fetch, confirm: BASELINE_CONFIRM }));
  assert.equal(m.sent.length, 0, "the transport is never called");
  assert.equal(r.sent, 0);
  assert.equal(r.failed, n);
  assert.ok(r.results.every((row) => row.ok === false));
  assert.equal(new PeriskopeStore(root).automatchAlertSentRows().length, before, "no sent-log row for the held alerts");
  const loud = errors.filter((line) => line.includes('"automatchAlert":"reply-to-missing"'));
  assert.equal(loud.length, 1, "one loud line per run");
  assert.deepEqual(JSON.parse(loud[0]), {
    automatchAlert: "reply-to-missing",
    skipped: n,
    hint: "set AUTOMATCH_ALERT_REPLY_SECRET or turn AUTOMATCH_ALERT_REPLY_ENABLED off",
  });
  assert.doesNotMatch(loud[0], /@|reply-secret|msg-reply-to|[0-9a-f]{24}/, "no addresses, ids or secrets in the log");
});

test("(c) regression: the strong alerts from loadAutoMatchAlerts and syncAutoMatchAlerts still carry the token", async () => {
  const root = seedRoot(ASKS);
  const env = { ...SENDING, ...REPLY_ON };
  const loaded = await loadAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW });
  assert.ok(loaded.alerts.length > 0);
  for (const a of loaded.alerts) {
    assert.match(a.replyTo ?? "", TOKENIZED);
    assert.equal(a.invitesReply, true);
  }
  const m = recorder();
  const r = await syncAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW, fetch: m.fetch });
  assert.ok(r.sent > 0);
  assert.equal(r.failed, 0);
  assert.equal(m.sent.length, r.sent);
  for (const s of m.sent) {
    assert.match(s.reply_to ?? "", TOKENIZED);
    assert.ok(s.text.includes(ALERT_REPLY_FOOTER));
  }
});

test("(d) the softer live path: its emails carry the tokenized Reply-To and the footer", async () => {
  const root = seedRoot(SOFT_ASKS);
  const env = { ...GATE, AUTOMATCH_ALERT_ENABLED: "1", AUTOMATCH_SOFT_ALERT_ENABLED: "1", RESEND_API_KEY: FAKE_KEY, ...REPLY_ON };
  const loaded = await loadAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW });
  assert.equal(loaded.soft.live, true);
  assert.ok(loaded.soft.alerts.length > 0, "there are softer alerts");
  for (const a of loaded.soft.alerts) assert.match(a.replyTo ?? "", TOKENIZED, "attached on the loaded softer alerts too");
  const m = recorder();
  const r = await syncAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW, fetch: m.fetch });
  const soft = m.sent.filter((s) => /budget not given/.test(s.subject));
  assert.ok(soft.length > 0, "a softer email was sent");
  assert.equal(r.soft.sent, soft.length);
  for (const s of m.sent) {
    assert.match(s.reply_to ?? "", TOKENIZED);
    assert.doesNotMatch(s.reply_to ?? "", /admin@/);
    assert.ok(s.text.includes(ALERT_REPLY_FOOTER));
  }
});

test("(e) size-flex release: a flex-held pair, confirmed, is sent through syncAutoMatchAlerts with the token for its request", async () => {
  const FLEX_ASK = "Looking to rent a 2 bed apartment in Westmoorings, 1,000 sq ft, up to TT$9,000";
  const flexMsg = "msg-reply-to-flex";
  const REQ = requestIdOf(flexMsg);
  const LISTINGS_FLEX = [
    LISTING({ id: "flex-flat", title: "Flex flat, Westmoorings", url: "https://1on1realtors.com/property/flex-flat", squareFeet: "900 sq ft" }),
    LISTING({ id: "fits-flat", title: "Fits flat, Westmoorings", url: "https://1on1realtors.com/property/fits-flat", squareFeet: "1,000 sq ft" }),
  ];
  const root = seedRoot([{ messageId: flexMsg, senderPhone: "+18685550197", originalText: FLEX_ASK, price: 9_000 }]);
  const seam = seamOf(LISTINGS_FLEX);
  const env = { ...SENDING, ...REPLY_ON };

  const pairs = await runPairs(root, LISTINGS_FLEX);
  const held = pairs.find((p) => p.ask.postId === REQ && p.listing.title === "Flex flat, Westmoorings");
  assert.equal(held?.sizeHold?.kind, "flex", "900 sq ft against 1,000 is held for a size confirm");

  // Before the confirm: the held pair is not sent (the fitting one is).
  const before = recorder();
  await syncAutoMatchAlerts({ env, root, seam, areas: AREAS, now: NOW, fetch: before.fetch });
  assert.equal(before.sent.some((s) => s.text.includes("flex-flat")), false);

  new PeriskopeStore(root).confirmSizeFlex([REQ], DANA, NOW.toISOString());
  const after = recorder();
  await syncAutoMatchAlerts({ env, root, seam, areas: AREAS, now: NOW, fetch: after.fetch });
  const flex = after.sent.filter((s) => s.text.includes("flex-flat"));
  assert.equal(flex.length, 1, "the released pair is sent once");
  assert.match(flex[0].reply_to ?? "", TOKENIZED);
  assert.ok(flex[0].reply_to?.startsWith(`am+${REQ}`), "the token is for this request");
  assert.ok(flex[0].text.includes(ALERT_REPLY_FOOTER));
});

test("(f) receiving off: the baseline has no outcome footer, no token, and the configured office Reply-To (unchanged)", async () => {
  const root = seedRoot(ASKS);
  const n = await seedSuppressed(root);
  const env = { ...GATE, RESEND_API_KEY: FAKE_KEY };
  const loaded = await loadAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW });
  assert.ok(loaded.alerts.every((a) => a.invitesReply === undefined && a.replyTo === undefined));
  const m = recorder();
  const r = await sendBaselineAutoMatchAlerts({ env, root, seam: seamOf(LISTINGS), areas: AREAS, now: NOW, fetch: m.fetch, confirm: BASELINE_CONFIRM });
  assert.equal(r.sent, n);
  for (const s of m.sent) {
    assert.equal(s.reply_to, alertReplyTo(env));
    assert.equal(s.reply_to, "admin@1on1realtors.com");
    assert.equal(s.text.includes(ALERT_REPLY_FOOTER), false);
  }
});

test("(g) the one-off test alert is unchanged: to the test address only, the office Reply-To, no outcome footer", async () => {
  const env = { ...SENDING, ...REPLY_ON };
  assert.equal(buildTestAutoMatchAlert(NOW).invitesReply, undefined);
  const m = recorder();
  const r = await sendTestAutoMatchAlert({ env, now: NOW, fetch: m.fetch });
  assert.equal(r.ok, true);
  assert.equal(m.sent.length, 1);
  assert.deepEqual(m.sent[0].to, [TEST_ALERT_TO]);
  assert.equal(m.sent[0].reply_to, alertReplyTo(env));
  assert.equal(m.sent[0].text.includes(ALERT_REPLY_FOOTER), false);
  assert.ok(m.sent[0].subject.startsWith("[TEST]"));
});
