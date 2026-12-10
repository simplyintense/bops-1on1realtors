import { automatchRun, type AutomatchOpts, type AutomatchRow } from "./automatch.ts";
import { periskopeRoot } from "./periskope-root.ts";
import { PeriskopeStore } from "./periskope-store.ts";
import {
  ALERT_NAME,
  BASELINE_CONFIRM,
  SEND_OFF,
  TEST_ALERT_TO,
  alertEnabled,
  alertFromAddress,
  alertFromHeader,
  alertKey,
  alertIdempotencyKey,
  alertOptsFromEnv,
  listingIdPart,
  alertReplyTo,
  alertSendExisting,
  alertSendState,
  alertAttribution,
  buildAutoMatchAlert,
  buildAutoMatchAlerts,
  buildTestAutoMatchAlert,
  flipReport,
  planAlertDispatch,
  oneShotAgentStatus,
  planOneShotSend,
  type AlertInput,
  type AlertSentRow,
  type AutoMatchAlert,
} from "../flow/automatch-alert.ts";
import { FIRST_REVIEW_SEEDS, resolveReviewSeeds, reviewKeysOf } from "../flow/automatch-alert-review.ts";
import { shortListingTitle } from "../flow/listing-title.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import type { SeamAgent } from "../flow/crm-seam.ts";
import { isOwnAgentListing, type AgentIdentity } from "../flow/agent-identity.ts";
import { hasResendKey, resendApiKey, resendInputOf, sendResendEmail, type SendFetch } from "./automatch-alert-resend.ts";
import { replyToForAlert } from "./automatch-alert-reply.ts";
import { digestRows, foldedAlertSiblings } from "../flow/admin-digest.ts";
import { handledOfSent } from "../flow/alert-dedupe.ts";
import { bandOf } from "../flow/automatch.ts";
import {
  buildSoftAutoMatchAlerts,
  planSoftDispatch,
  softAlertEnabled,
  softAlertPreview,
  softIdempotencyKey,
  softPreviewOf,
  type SoftPlan,
  type SoftSentRow,
} from "../flow/automatch-soft-alert.ts";
import { emailable } from "../flow/size-gate.ts";

/**
 * Auto-Match Alert loader and live dispatcher (realty/flow/automatch-alert.ts builds each email;
 * realty/node/automatch-alert-resend.ts talks to Resend). Reads the same Automatch as the desk, plans what to send or
 * suppress, and records sent keys so a match is emailed at most once. Live sending needs AUTOMATCH_ALERT_ENABLED and
 * RESEND_API_KEY. While the flag is off, current strong matches are recorded as suppressed so flipping the flag on later
 * does not bulk-email the backlog. A successful send (or a Resend idempotent replay) is the only thing that marks a
 * key as sent.
 */

export type AlertLoad = {
  alerts: AutoMatchAlert[];
  plan: ReturnType<typeof planAlertDispatch>;
  flip: ReturnType<typeof flipReport>;
  /** Same-demand siblings and both-sides-1on1 matches: record as suppressed, never email. */
  recordSuppressed: AlertSentRow[];
  enabled: boolean;
  sendExisting: boolean;
  sending: boolean;
  hasTransport: boolean;
  message: string;
  /** The softer "budget not given" emails (automatch-soft-alert.ts). Both switches off by default. */
  soft: SoftLoad;
  /**
   * Only when the CRM wasn't fully read this run (the agents, properties or places): the tables not read. Then nothing is planned,
   * nothing is sent or recorded, and `message` says so. Absent in a normal run.
   */
  crmIncomplete?: string[];
};

/** The shown message while a run is held for an incomplete CRM read. No names, no addresses. */
export const CRM_HELD_MESSAGE = "The CRM wasn't fully read this run, so no alerts were sent. The next run will send normally.";

export type SoftLoad = {
  alerts: AutoMatchAlert[];
  plan: SoftPlan;
  /** Same-demand reposts folded under a kept softer email: recorded, never emailed. */
  siblings: SoftSentRow[];
  /** Live sending is on (AUTOMATCH_SOFT_ALERT_ENABLED and AUTOMATCH_ALERT_ENABLED, and no preview). */
  live: boolean;
  /** Preview mode: capped, to the preview address only. */
  preview: boolean;
};

/** The per-alert tokenized Reply-To, on every alert that has a token (receiving on, secret and domain set). Others keep none. */
function attachReplyTo(alerts: AutoMatchAlert[], env: Env): void {
  for (const a of alerts) {
    const replyTo = replyToForAlert(a, env);
    if (replyTo) a.replyTo = replyTo;
  }
}

function asInput(row: AutomatchRow, agents: readonly SeamAgent[]): AlertInput {
  const email = row.listing.agentId != null ? (agents.find((a) => a.id === row.listing.agentId)?.email ?? null) : null;
  return { ...row, agentEmail: email };
}

/**
 * Never an alert for a request the listing's own agent posted (automatchRun already leaves these out; this is the second check at the
 * point an alert is built). Pure.
 */
export function notOwnListingRows(rows: readonly AutomatchRow[], agents: readonly AgentIdentity[]): AutomatchRow[] {
  return rows.filter((r) => !isOwnAgentListing({ phone: r.ask.senderPhone || r.ask.sender }, r.listing.agentId ?? 0, agents));
}

export async function loadAutoMatchAlerts(o: AutomatchOpts & { test?: boolean } = {}): Promise<AlertLoad> {
  const env = o.env ?? runtimeEnv();
  const root = o.root ?? periskopeRoot(env);
  const now = o.now ?? new Date();
  const { result, agents, crm } = await automatchRun({ ...o, env, root, now });
  const store = new PeriskopeStore(root);
  // What has already been sent for a pair, strong and soft: a sibling unit already sent stays the one the alert names (alert-dedupe.ts).
  const sent = store.automatchAlertSentRows();
  const softSent = store.softAlertSentRows();
  const handled = handledOfSent(sent);
  const opts = { ...alertOptsFromEnv(env, now, { statuses: store.matchStatuses(), test: o.test }), handled };
  const sendable = notOwnListingRows(emailable(result.pairs), agents);
  const inputs = sendable.map((p) => asInput(p, agents));
  const alerts = buildAutoMatchAlerts(inputs, opts);
  attachReplyTo(alerts, env);
  const enabled = alertEnabled(env);
  const sendExisting = alertSendExisting(env);
  const holdKeys = reviewKeysOf(resolveReviewSeeds(sendable, FIRST_REVIEW_SEEDS));
  const plan = planAlertDispatch(alerts, sent, { enabled, sendExisting, holdKeys });
  const state = alertSendState(env);
  const hasTransport = hasResendKey(env);
  const kept = digestRows(inputs, opts.statuses, undefined, handled);
  const siblings = foldedAlertSiblings(inputs, kept, opts.statuses);
  const ourAgent = inputs.flatMap((r) =>
    r.ourAgent && bandOf(r.score) === "strong" && r.ask.postId ? [{ requestId: r.ask.postId, listingKey: r.listingKey, ...listingIdPart(r.listing.id) }] : [],
  );
  const recordSuppressed: AlertSentRow[] = [...siblings, ...ourAgent].map((r) => ({ ...r, at: now.toISOString(), kind: "suppressed" as const }));
  const preview = softAlertPreview(env);
  const live = softAlertEnabled(env) && enabled && !preview;
  const built = buildSoftAutoMatchAlerts(inputs, { ...opts, handled: [...handled, ...handledOfSent(softSent)] });
  attachReplyTo(built.alerts, env);
  const softPlan = planSoftDispatch(built.alerts, softSent, sent, { live, preview });
  // An incomplete CRM read (an agent or listing table, or the places) fails closed: the alerts stay for the page, but nothing is planned,
  // sent or recorded, so the next complete run sends each pair once, as normal.
  if (!crm.complete) {
    return {
      alerts,
      plan: { send: [], suppress: [], skip: [] },
      flip: flipReport(alerts, sent, holdKeys),
      recordSuppressed: [],
      enabled,
      sendExisting,
      sending: enabled && hasTransport,
      hasTransport,
      message: CRM_HELD_MESSAGE,
      soft: { alerts: built.alerts, plan: { send: [], preview: [], skip: [], alreadyStrong: [] }, siblings: [], live, preview },
      crmIncomplete: crm.missing,
    };
  }
  return {
    alerts,
    plan,
    flip: flipReport(alerts, sent, holdKeys),
    recordSuppressed,
    enabled,
    sendExisting,
    sending: enabled && hasTransport,
    hasTransport,
    message: state.message,
    soft: {
      alerts: built.alerts,
      plan: softPlan,
      siblings: built.siblings.map((r) => ({ ...r, at: now.toISOString(), kind: "suppressed" as const })),
      live,
      preview,
    },
  };
}

export type SoftSyncResult = { candidates: number; wouldSend: number; sent: number; failed: number; previewed: number; live: boolean; preview: boolean };
/** `held: true` only when the run was held for an incomplete CRM read: nothing was sent, and nothing was written to the sent log. */
export type SyncAlertsResult = { suppressed: number; wouldSend: number; skipped: number; sent: number; failed: number; enabled: boolean; soft: SoftSyncResult; held?: true };

/**
 * Record suppressions when sending is off (or on a first enabled tick with an empty store). When the flag is on and a
 * Resend key is present, deliver plan.send and mark a key sent only after a successful send. Never throws to the caller:
 * the poll and the intake wrap this too. Returns counts only, no addresses or phone numbers.
 */
export async function syncAutoMatchAlerts(o: AutomatchOpts & { fetch?: SendFetch } = {}): Promise<SyncAlertsResult> {
  const env = o.env ?? runtimeEnv();
  const root = o.root ?? periskopeRoot(env);
  const now = o.now ?? new Date();
  const loaded = await loadAutoMatchAlerts({ ...o, env, root, now });
  if (loaded.crmIncomplete) {
    // Table names only: no ids, no addresses, no secrets.
    console.warn(`Auto-Match alerts held: the CRM wasn't fully read (${loaded.crmIncomplete.join(", ")}). Nothing sent or recorded this run.`);
  }
  const store = new PeriskopeStore(root);
  const at = now.toISOString();
  const suppress: AlertSentRow[] = [
    ...loaded.plan.suppress.map((a) => ({ requestId: a.requestId, listingKey: a.listingKey, ...listingIdPart(a.listingId), at, kind: "suppressed" as const })),
    ...loaded.recordSuppressed.map((r) => ({ ...r, at })),
  ];
  const added = store.recordAutomatchAlertSent(suppress);
  let sent = 0;
  let failed = 0;
  if (loaded.enabled && loaded.plan.send.length && hasResendKey(env)) {
    const r = await deliverAlerts(loaded.plan.send, { env, now, store, fetch: o.fetch });
    sent = r.sent;
    failed = r.failed;
  }
  const soft = await syncSoftAlerts(loaded.soft, { env, now, store, fetch: o.fetch });
  return { suppressed: added, wouldSend: loaded.plan.send.length, skipped: loaded.plan.skip.length, sent, failed, enabled: loaded.enabled, soft, ...(loaded.crmIncomplete ? { held: true as const } : {}) };
}

/**
 * The softer emails. With neither switch on, nothing is sent and nothing is written (a pair that is a candidate later is still
 * emailed then). Live: send each pair with no softer record to its holding agent and record it as sent after a successful send, and
 * record folded reposts as suppressed. Preview: send at most SOFT_PREVIEW_MAX to the preview address only (no agent, no CC, no
 * BCC) and record each as a preview, which never counts as sent. A failed send writes nothing and is tried on the next run.
 */
export async function syncSoftAlerts(
  soft: SoftLoad,
  o: { env: Env; now: Date; store: PeriskopeStore; fetch?: SendFetch; gapMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<SoftSyncResult> {
  const counts: SoftSyncResult = { candidates: soft.alerts.length, wouldSend: soft.preview ? soft.plan.preview.length : soft.plan.send.length, sent: 0, failed: 0, previewed: 0, live: soft.live, preview: soft.preview };
  if (!soft.live && !soft.preview) return counts;
  if (soft.preview) {
    if (!hasResendKey(o.env) || !soft.plan.preview.length) return counts;
    const r = await deliverAlerts(soft.plan.preview.map((a) => softPreviewOf(a, TEST_ALERT_TO)), {
      ...o,
      idempotencyKey: (a) => softIdempotencyKey(a.requestId, a.listingKey) + ":preview",
      mark: (a, at) => o.store.markSoftAlert({ requestId: a.requestId, listingKey: a.listingKey, ...listingIdPart(a.listingId), at, kind: "preview" }),
    });
    counts.previewed = r.sent;
    counts.failed = r.failed;
    return counts;
  }
  o.store.recordSoftAlertSent(soft.siblings);
  if (soft.plan.send.length && hasResendKey(o.env)) {
    const r = await deliverAlerts(soft.plan.send, {
      ...o,
      idempotencyKey: (a) => softIdempotencyKey(a.requestId, a.listingKey),
      mark: (a, at) => o.store.markSoftAlert({ requestId: a.requestId, listingKey: a.listingKey, ...listingIdPart(a.listingId), at, kind: "sent" }),
    });
    counts.sent = r.sent;
    counts.failed = r.failed;
  }
  return counts;
}

/** A safe wrapper for the poller and the intake: never throws, no PII in the log, never prints secrets. */
export async function syncAutoMatchAlertsSafely(o: AutomatchOpts = {}): Promise<void> {
  try {
    const r = await syncAutoMatchAlerts(o);
    console.log(JSON.stringify({ automatchAlert: "ok", suppressed: r.suppressed, wouldSend: r.wouldSend, skipped: r.skipped, sent: r.sent, failed: r.failed, enabled: r.enabled, soft: r.soft }));
  } catch (e) {
    console.error(JSON.stringify({ automatchAlert: "error", error: (e as Error).message ?? String(e) }));
  }
}

/**
 * Gate on the full re-score. A full run only happens when a NEW inbound buyer request was stored since the last run
 * (noteInboundRequest, called by the intake), or when 60+ minutes have passed since the last full run (the poller's
 * guaranteed run, so new or changed CRM listings still alert older requests). Process-wide, like the coalescer below.
 */
export const FULL_RUN_EVERY_MS = 60 * 60_000;
type AutoMatchGate = { pendingInbound: boolean; lastFullAt: number; fullRuns: number };
const gateHolder = globalThis as unknown as { __bopsAutoMatchGate?: AutoMatchGate };
const gate = (): AutoMatchGate => (gateHolder.__bopsAutoMatchGate ??= { pendingInbound: false, lastFullAt: 0, fullRuns: 0 });

export function noteInboundRequest(): void {
  gate().pendingInbound = true;
}

export function hasPendingInbound(): boolean {
  return gate().pendingInbound;
}

export function fullSyncDue(nowMs: number): boolean {
  const g = gate();
  return g.pendingInbound || nowMs - g.lastFullAt >= FULL_RUN_EVERY_MS;
}

/**
 * One full re-score. Clears the pending flag before the run, so a request that arrives mid-run sets it again and gets the
 * next run. Never throws (syncAutoMatchAlertsSafely).
 */
export async function runFullAutoMatchSync(o: AutomatchOpts = {}): Promise<void> {
  const g = gate();
  g.pendingInbound = false;
  g.lastFullAt = o.now?.getTime() ?? Date.now();
  g.fullRuns += 1;
  await syncAutoMatchAlertsSafely(o);
}

/** A copy of the gate, for tests. */
export function autoMatchGateState(): AutoMatchGate {
  return { ...gate() };
}

export function resetAutoMatchGateForTests(): void {
  gateHolder.__bopsAutoMatchGate = { pendingInbound: false, lastFullAt: 0, fullRuns: 0 };
}

/**
 * The intake (one call per WhatsApp message) asks for an Auto-Match sync after every stored buyer request. A full run re-scores every
 * request against every listing, and on the hosted shared-CPU machine one every few seconds used up the CPU allowance:
 * Fly then throttled the machine, the health check timed out and sign-in pages answered 503 or hung (Nov 23). So the
 * intake's calls are coalesced: at most one run at a time, at most one per INTAKE_ALERT_GAP_MS, and a call that lands
 * inside the gap schedules one trailing run so nothing is missed. Each run goes through runFullAutoMatchSync, so the
 * poller's hourly run and the intake share one gate. The poller (every 10 minutes) gates its own call on fullSyncDue.
 */
export const INTAKE_ALERT_GAP_MS = 3 * 60_000;
const coalesce = globalThis as unknown as { __bopsAlertCoalesce?: { running: boolean; lastAt: number; timer: ReturnType<typeof setTimeout> | null; next: AutomatchOpts | null } };
export function syncAutoMatchAlertsCoalesced(o: AutomatchOpts = {}, gapMs = INTAKE_ALERT_GAP_MS): Promise<void> {
  if (gapMs <= 0) return runFullAutoMatchSync(o);
  const c = (coalesce.__bopsAlertCoalesce ??= { running: false, lastAt: 0, timer: null, next: null });
  const { now: _ignored, ...rest } = o;
  c.next = rest;
  const fire = async () => {
    c.timer = null;
    if (c.running || !c.next) return;
    const opts = c.next;
    c.next = null;
    c.running = true;
    c.lastAt = Date.now();
    try {
      await runFullAutoMatchSync(opts);
    } finally {
      c.running = false;
      if (c.next && !c.timer) schedule();
    }
  };
  const schedule = () => {
    const wait = Math.max(0, c.lastAt + gapMs - Date.now());
    c.timer = setTimeout(() => void fire(), wait);
    (c.timer as { unref?: () => void }).unref?.();
  };
  if (!c.running && !c.timer) schedule();
  return Promise.resolve();
}

export type DeliveredAlert = {
  agent: string;
  listingTitle: string;
  ageDays: number | null;
  requestId: string;
  listingKey: string;
  ok: boolean;
  id: string | null;
};

/** Space sends so a burst stays under Resend's 10/sec cap (8/sec). Tests may pass 0. */
export const ALERT_SEND_GAP_MS = 125;
const ALERT_SEND_RETRIES = 4;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function deliverAlerts(
  alerts: AutoMatchAlert[],
  o: {
    env: Env;
    now: Date;
    store: PeriskopeStore;
    fetch?: SendFetch;
    gapMs?: number;
    sleep?: (ms: number) => Promise<void>;
    /** The softer emails use their own Idempotency-Key and their own record. Default: the strong alert's. */
    idempotencyKey?: (a: AutoMatchAlert) => string;
    mark?: (a: AutoMatchAlert, at: string) => void;
  },
): Promise<{ sent: number; failed: number; results: DeliveredAlert[] }> {
  const apiKey = resendApiKey(o.env);
  if (!apiKey) {
    return {
      sent: 0,
      failed: alerts.length,
      results: alerts.map((a) => ({ agent: a.toName, listingTitle: a.listingTitle, ageDays: a.ageDays, requestId: a.requestId, listingKey: a.listingKey, ok: false, id: null })),
    };
  }
  const fetchImpl = o.fetch ?? fetch;
  const sleep = o.sleep ?? defaultSleep;
  const gapMs = o.gapMs ?? ALERT_SEND_GAP_MS;
  const from = alertFromHeader(o.env);
  const defaultReplyTo = alertReplyTo(o.env);
  const at = o.now.toISOString();
  let sent = 0;
  let failed = 0;
  const results: DeliveredAlert[] = [];
  let lastSentAt = 0;
  let replyToMissing = 0;
  for (const a of alerts) {
    // A reply-inviting alert must never go to the office address: with no token, skip it (not sent, not marked, counted as failed).
    const replyTo = a.replyTo ?? (a.invitesReply ? replyToForAlert(a, o.env) : defaultReplyTo);
    if (!replyTo) {
      replyToMissing += 1;
      failed += 1;
      results.push({ agent: a.toName, listingTitle: a.listingTitle, ageDays: a.ageDays, requestId: a.requestId, listingKey: a.listingKey, ok: false, id: null });
      continue;
    }
    const wait = lastSentAt ? gapMs - (Date.now() - lastSentAt) : 0;
    if (wait > 0) await sleep(wait);
    let result: Awaited<ReturnType<typeof sendResendEmail>> | undefined;
    for (let attempt = 0; attempt <= ALERT_SEND_RETRIES; attempt++) {
      result = await sendResendEmail(
        resendInputOf(a, { from, replyTo, idempotencyKey: o.idempotencyKey ? o.idempotencyKey(a) : alertIdempotencyKey(a.requestId, a.listingKey) }),
        { apiKey, fetch: fetchImpl },
      );
      lastSentAt = Date.now();
      if (result.ok || !result.retryable || attempt === ALERT_SEND_RETRIES) break;
      const status = result.status ?? 0;
      const backoff = (status === 429 ? 250 : 200) * (attempt + 1);
      await sleep(backoff);
    }
    if (result?.ok) {
      if (o.mark) o.mark(a, at);
      else o.store.markAutomatchAlertSent({ requestId: a.requestId, listingKey: a.listingKey, ...listingIdPart(a.listingId), at, kind: "sent" });
      sent += 1;
      results.push({ agent: a.toName, listingTitle: a.listingTitle, ageDays: a.ageDays, requestId: a.requestId, listingKey: a.listingKey, ok: true, id: result.id });
    } else {
      console.error(JSON.stringify({ automatchAlert: "send-failed", retryable: result && !result.ok ? result.retryable : false, status: result && !result.ok ? result.status : undefined, error: result && !result.ok ? result.error : "no result", requestId: a.requestId }));
      failed += 1;
      results.push({ agent: a.toName, listingTitle: a.listingTitle, ageDays: a.ageDays, requestId: a.requestId, listingKey: a.listingKey, ok: false, id: null });
    }
  }
  if (replyToMissing) {
    // One line per run, counts only: no addresses, ids or secrets.
    console.error(JSON.stringify({ automatchAlert: "reply-to-missing", skipped: replyToMissing, hint: "set AUTOMATCH_ALERT_REPLY_SECRET or turn AUTOMATCH_ALERT_REPLY_ENABLED off" }));
  }
  return { sent, failed, results };
}

export type OneShotSkipped = {
  reason: "no assigned agent" | "no agent email" | "unresolved";
  agent: string | null;
  listingTitle: string;
  listingUrl: string | null;
  ageDays: number | null;
  score: number | null;
};

export type BaselinePreview = {
  agent: string;
  listingTitle: string;
  ageDays: number | null;
  subject: string;
  score: number;
};
export type BaselineSendResult = {
  dryRun: boolean;
  wouldSend: number;
  sent: number;
  failed: number;
  results: Array<BaselinePreview & { id?: string | null; ok?: boolean }>;
  skipped: OneShotSkipped[];
  error?: string;
};

/**
 * One-shot send of the suppressed baseline plus the first-review matches, de-duplicated by request and listing.
 * Listings with no assigned agent (or no agent email) are skipped and reported, not emailed to the office.
 * dryRun previews only. A live send requires confirm === BASELINE_CONFIRM, marks each successful send as sent
 * so it can never go again, and returns Resend ids plus agent names only. Genuinely new matches are not sent.
 */
export async function sendBaselineAutoMatchAlerts(
  o: AutomatchOpts & { fetch?: SendFetch; dryRun?: boolean; confirm?: string } = {},
): Promise<BaselineSendResult> {
  const env = o.env ?? runtimeEnv();
  const root = o.root ?? periskopeRoot(env);
  const now = o.now ?? new Date();
  const { result, agents } = await automatchRun({ ...o, env, root, now });
  const store = new PeriskopeStore(root);
  const sentRows = store.automatchAlertSentRows();
  const opts = { ...alertOptsFromEnv(env, now, { statuses: store.matchStatuses() }), oneShot: true };
  const sendable = notOwnListingRows(emailable(result.pairs), agents);
  const inputs = sendable.map((p) => asInput(p, agents));
  const inputByKey = new Map(inputs.map((r) => [`${r.ask.postId}|${r.listingKey}`, r]));
  const resolved = resolveReviewSeeds(sendable, FIRST_REVIEW_SEEDS);
  const reviewKeys = reviewKeysOf(resolved);
  const skipped: OneShotSkipped[] = [];
  for (const r of resolved) {
    if (!r.pair) {
      skipped.push({
        reason: "unresolved",
        agent: null,
        listingTitle: r.seed.listingUrl,
        listingUrl: r.seed.listingUrl,
        ageDays: null,
        score: null,
      });
    }
  }
  const usedSubjects = new Set<string>();
  const built: AutoMatchAlert[] = [];
  const seen = new Set<string>();
  const considerKeys = new Set<string>([
    ...sentRows.filter((r) => r.kind === "suppressed").map((r) => `${r.requestId}|${r.listingKey}`),
    ...reviewKeys,
  ]);
  for (const key of considerKeys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const row = inputByKey.get(key);
    if (!row) continue;
    const listingTitle = shortListingTitle(row.listing);
    const status = oneShotAgentStatus(row);
    if (status !== "ok") {
      skipped.push({
        reason: status,
        agent: status === "no assigned agent" ? null : (row.listing.agentName ?? "Agent"),
        listingTitle,
        listingUrl: row.listing.url ?? null,
        ageDays: null,
        score: row.score,
      });
      continue;
    }
    built.push(buildAutoMatchAlert(row, { ...opts, usedSubjects, oneShot: true }));
  }
  const toSend = planOneShotSend(built, sentRows, { reviewKeys });
  const preview: BaselinePreview[] = toSend.map((a) => ({
    agent: a.toName,
    listingTitle: a.listingTitle,
    ageDays: a.ageDays,
    subject: a.subject,
    score: a.score,
  }));
  if (o.dryRun) {
    return { dryRun: true, wouldSend: toSend.length, sent: 0, failed: 0, results: preview, skipped };
  }
  if (o.confirm !== BASELINE_CONFIRM) {
    return {
      dryRun: false,
      wouldSend: toSend.length,
      sent: 0,
      failed: 0,
      results: preview,
      skipped,
      error: `Refused: --send-baseline requires --dry-run or --confirm ${BASELINE_CONFIRM}. Nothing was sent.`,
    };
  }
  if (!hasResendKey(env)) {
    return { dryRun: false, wouldSend: toSend.length, sent: 0, failed: toSend.length, results: preview, skipped, error: "RESEND_API_KEY is not set" };
  }
  const r = await deliverAlerts(toSend, { env, now, store, fetch: o.fetch });
  return {
    dryRun: false,
    wouldSend: toSend.length,
    sent: r.sent,
    failed: r.failed,
    skipped,
    results: r.results.map((row, i) => ({ ...preview[i], ok: row.ok, id: row.id })),
  };
}

export type TestSendResult = { ok: true; id: string } | { ok: false; error: string; status?: number | null };

/**
 * One [TEST] alert to TEST_ALERT_TO only, with no CC or BCC. Works while AUTOMATCH_ALERT_ENABLED is off. Does not
 * record a sent-key for the fake listing. Never logs the API key.
 */
export async function sendTestAutoMatchAlert(o: { env?: Env; now?: Date; fetch?: SendFetch; baseUrl?: string; agedDays?: number } = {}): Promise<TestSendResult> {
  const env = o.env ?? runtimeEnv();
  const now = o.now ?? new Date();
  const apiKey = resendApiKey(env);
  if (!apiKey) return { ok: false, error: "RESEND_API_KEY is not set" };
  const alert = buildTestAutoMatchAlert(now, { fromName: alertAttribution(env).fromName, fromEmail: alertFromAddress(env), baseUrl: o.baseUrl, agedDays: o.agedDays });
  const result = await sendResendEmail(
    resendInputOf(alert, {
      from: alertFromHeader(env),
      replyTo: alertReplyTo(env),
      to: [TEST_ALERT_TO],
      cc: [],
      bcc: [],
      idempotencyKey: `automatch-alert-test:${now.toISOString()}`,
    }),
    { apiKey, fetch: o.fetch ?? fetch },
  );
  if (result.ok) return { ok: true, id: result.id };
  return { ok: false, error: result.error, status: result.status };
}

/**
 * Owners' preview (app/api/realty/automatch-alert and the Auto-Match Alert page). Owners only. GET renders only.
 * GET text/html of the first alert, or ?format=txt, or ?format=json for the plan counts (no phone numbers in json).
 */
export async function automatchAlertRoute(request: Request, o: AutomatchOpts = {}): Promise<Response> {
  const env = o.env ?? runtimeEnv();
  const loaded = await loadAutoMatchAlerts({ ...o, env });
  const format = new URL(request.url).searchParams.get("format");
  if (format === "json") {
    return Response.json(
      {
        name: ALERT_NAME,
        enabled: loaded.enabled,
        sending: loaded.sending,
        hasTransport: loaded.hasTransport,
        message: loaded.message,
        alerts: loaded.alerts.length,
        wouldSend: loaded.plan.send.length,
        wouldSuppress: loaded.plan.suppress.length,
        skipped: loaded.plan.skip.length,
        flip: loaded.flip,
        subjects: loaded.alerts.map((a) => ({ to: a.to, cc: a.cc, from: a.from, subject: a.subject })),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const body = loaded.alerts.map((a) => (format === "txt" ? `To: ${a.to}\nCc: ${a.cc.join(", ")}\nFrom: ${a.from}\nSubject: ${a.subject}\n\n${a.text}` : a.html)).join(format === "txt" ? "\n\n-----\n\n" : "\n");
  const empty = format === "txt" ? "No new strong matches to preview.\n" : `<!doctype html><html><body><p>No new strong matches to preview.</p></body></html>`;
  return new Response(body || empty, {
    headers: { "content-type": format === "txt" ? "text/plain; charset=utf-8" : "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Owners' one-off test send. Always to TEST_ALERT_TO, never CC/BCC, works with the live flag off. */
export async function automatchAlertTestSendRoute(o: AutomatchOpts & { fetch?: SendFetch; now?: Date; baseUrl?: string } = {}): Promise<Response> {
  const env = o.env ?? runtimeEnv();
  const result = await sendTestAutoMatchAlert({ env, now: o.now, fetch: o.fetch, baseUrl: o.baseUrl });
  if (result.ok) return Response.json({ ok: true, id: result.id }, { headers: { "cache-control": "no-store" } });
  const status = result.error === "RESEND_API_KEY is not set" ? 503 : 502;
  return Response.json({ ok: false, error: result.error }, { status, headers: { "cache-control": "no-store" } });
}

export { BASELINE_CONFIRM, SEND_OFF, TEST_ALERT_TO, alertKey };
