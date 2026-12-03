import { createHmac, timingSafeEqual } from "node:crypto";
import { runtimeEnv, type Env } from "../flow/env.ts";
import {
  ALERT_REPLY_SECRET_FLAG,
  agentSubjectOf,
  agentWordsOf,
  alertReplyAddress,
  alertReplyDomain,
  alertReplyEnabled,
  parseAlertReply,
  tokenFromAddress,
  tokensFromAddresses,
  type ParsedAlertReply,
} from "../flow/automatch-alert-reply.ts";
import { alertReplyNoteOf, blankAlertReplyContext, type AlertReplyContext, type AlertReplyHint, type AlertReplyInput, type AlertReplyReview } from "../flow/alert-reply-review.ts";
import { phoneTail } from "../flow/demand-identity.ts";
import type { FeedbackContext } from "../flow/match-status.ts";
import { listingKey as listingKeyOf } from "../flow/match-status.ts";
import { requestLineOf } from "../flow/reason-review.ts";
import { defaultIntakeRoot } from "./requests.ts";
import { PeriskopeStore } from "./periskope-store.ts";
import { fetchReceivedEmail, type SendFetch } from "./automatch-alert-resend.ts";
import { fileAlertReplyReview } from "./alert-reply-review.ts";
import { exclusive } from "./periskope-intake.ts";

/**
 * Inbound replies to Auto-Match alerts. The webhook is metadata only (from, to, subject, email_id), so the body is fetched
 * from Resend's Received emails API (fetchReceivedEmail). Every reply is filed as a pending review for Teach
 * (realty/node/alert-reply-review.ts). Nothing here writes a match status or teaches anything. Off unless
 * AUTOMATCH_ALERT_REPLY_ENABLED=1. Never uses the 1on1realtors.com root as a receiving domain.
 *
 * Resend's current receiving MX for the reply subdomain is receive.forge.rmta.net. Do not change DNS from this code.
 * The receiving key is RESEND_RECEIVING_API_KEY (falls back to RESEND_API_KEY, which may be send-only).
 */

export function alertReplySecret(env: Env = {}): string | null {
  const raw = (env[ALERT_REPLY_SECRET_FLAG] ?? "").trim();
  return raw || null;
}

function hmacHex(secret: string, value: string, bytes = 8): string {
  return createHmac("sha256", secret).update(value).digest("hex").slice(0, bytes * 2);
}

/** A plus-address local-part token: 24-char request id + 16-char listing HMAC. */
export function replyTokenOf(requestId: string, listingKey: string, secret: string): string {
  return `${requestId}${hmacHex(secret, listingKey, 8)}`;
}

export function replyToForAlert(
  a: { requestId: string; listingKey: string },
  env: Env = {},
): string | null {
  if (!alertReplyEnabled(env)) return null;
  const secret = alertReplySecret(env);
  if (!secret) return null;
  return alertReplyAddress(replyTokenOf(a.requestId, a.listingKey, secret), alertReplyDomain(env));
}

export function listingKeyFromToken(
  token: string,
  sent: readonly { requestId: string; listingKey: string }[],
  secret: string,
): { requestId: string; listingKey: string } | null {
  const t = token.trim().toLowerCase();
  if (t.length < 32) return null;
  const requestId = t.slice(0, 24);
  const sig = t.slice(24);
  if (!/^[0-9a-f]{24}$/.test(requestId) || !/^[0-9a-f]{8,}$/.test(sig)) return null;
  const hits = sent.filter((r) => r.requestId === requestId && hmacHex(secret, r.listingKey, 8) === sig.slice(0, 16));
  return hits[0] ?? null;
}

function header(request: Request, name: string): string {
  return request.headers.get(name) ?? request.headers.get(name.toLowerCase()) ?? "";
}

/** True when the request carries the shared secret (Authorization Bearer, X-Webhook-Secret, or ?secret=). */
export function webhookAuthorized(request: Request, env: Env = {}): boolean {
  const secret = alertReplySecret(env);
  if (!secret) return false;
  const auth = header(request, "authorization");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const hdr = header(request, "x-webhook-secret") || header(request, "x-reply-secret");
  const url = new URL(request.url);
  const q = url.searchParams.get("secret") ?? "";
  const got = bearer || hdr || q;
  if (!got || got.length !== secret.length) return false;
  try {
    return timingSafeEqual(Buffer.from(got), Buffer.from(secret));
  } catch {
    return false;
  }
}

export type InboundReplyMail = {
  /** Resend's email id: the body is fetched by it, and it is the idempotency key. */
  emailId?: string | null;
  messageId?: string | null;
  /** When Resend received it (ISO). Used as the review time, so a repeat keeps the same identity. */
  createdAt?: string | null;
  from?: string | null;
  to?: string | string[] | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** data.email_id from Resend's email.received envelope, or a root-level email_id. Null when absent. */
export function emailIdOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const root = body as Record<string, unknown>;
  const data = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : {};
  return str(data.email_id) ?? str(root.email_id);
}

/**
 * Resend's email.received payload (metadata only: no text or html), or a plain { from, to, subject, text, html } body. To falls
 * back to data.received_for. The body fields are filled by the webhook from the Received emails API when they are absent.
 */
export function inboundMailOf(body: unknown): InboundReplyMail {
  if (!body || typeof body !== "object") return {};
  const root = body as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : root) as Record<string, unknown>;
  const email = (data.email && typeof data.email === "object" ? data.email : data) as Record<string, unknown>;
  const to = email.to ?? data.to ?? root.to ?? data.received_for;
  return {
    emailId: emailIdOf(body),
    messageId: str(data.message_id) ?? str(email.message_id),
    createdAt: str(data.created_at) ?? str(root.created_at),
    from: typeof email.from === "string" ? email.from : typeof data.from === "string" ? data.from : null,
    to: Array.isArray(to) ? to.map(String) : typeof to === "string" ? to : null,
    subject: typeof email.subject === "string" ? email.subject : typeof data.subject === "string" ? data.subject : null,
    text: typeof email.text === "string" ? email.text : typeof data.text === "string" ? data.text : null,
    html: typeof email.html === "string" ? email.html : typeof data.html === "string" ? data.html : null,
  };
}

function htmlToText(html: string): string {
  return html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const REQUEST_ID_PREFIX = /^[0-9a-f]{24}/;

/** The pair from the token, or, when no sent alert matches, the 24-character request prefix of the token (unmatched). */
function resolvePair(
  tokens: readonly string[],
  sent: readonly { requestId: string; listingKey: string }[],
  secret: string | null,
): { requestId: string | null; listingKey: string | null } {
  if (secret) {
    for (const token of tokens) {
      const pair = listingKeyFromToken(token, sent, secret);
      if (pair) return pair;
    }
  }
  const prefix = tokens.map((t) => (REQUEST_ID_PREFIX.test(t) ? t.slice(0, 24) : null)).find((x): x is string => !!x);
  return { requestId: prefix ?? null, listingKey: null };
}

/** The listing and request facts for the Teach card, from the live row and the match it names. Null fields when unknown. */
function contextOf(store: PeriskopeStore, requestId: string | null, listingKey: string | null): AlertReplyContext {
  const live = requestId ? store.live().find((r) => r.requestId === requestId) : undefined;
  const match = live && listingKey ? live.matches.find((m) => listingKeyOf(m) === listingKey) : undefined;
  return blankAlertReplyContext({
    listingTitle: match?.title ?? null,
    listingKey,
    askArea: live?.request.area ?? null,
    listingArea: match?.area ?? null,
    requestLine: live
      ? requestLineOf({ area: live.request.area, beds: live.request.beds, type: live.request.propertyType, intent: live.request.intent })
      : null,
  });
}

/**
 * The review this reply would file, or null when there are no agent words and no parsed outcome (nothing to review).
 * Reads the store only: it writes nothing. The note is the agent's own words; the hint is the canned outcome, if any.
 */
export function alertReplyInputOf(
  mail: InboundReplyMail,
  o: { store: PeriskopeStore; secret: string | null; domain?: string; now?: Date; sent?: readonly { requestId: string; listingKey: string }[] },
): AlertReplyInput | null {
  const tokens = tokensFromAddresses(mail.to, o.domain);
  if (!tokens.length) {
    const fallback = tokenFromAddress(Array.isArray(mail.to) ? mail.to[0] : mail.to ?? "");
    if (fallback) tokens.push(fallback);
  }
  const subject = mail.subject ?? "";
  const body = (mail.text ?? "").trim() || (mail.html ? htmlToText(mail.html) : "");
  const note = alertReplyNoteOf(agentWordsOf(body, subject));
  const parsed: ParsedAlertReply | null = parseAlertReply(body, agentSubjectOf(subject));
  if (!note && !parsed) return null;
  const pair = resolvePair(tokens, o.sent ?? o.store.automatchAlertSentRows(), o.secret);
  const hint: AlertReplyHint | undefined = parsed ? { status: parsed.status, ...(parsed.reason ? { reason: parsed.reason } : {}) } : undefined;
  const at = mail.createdAt && !Number.isNaN(Date.parse(mail.createdAt)) ? new Date(mail.createdAt).toISOString() : (o.now ?? new Date()).toISOString();
  return {
    emailId: mail.emailId ?? null,
    messageId: mail.messageId ?? null,
    requestId: pair.requestId,
    listingKey: pair.listingKey,
    from: str(mail.from),
    subject: str(subject),
    note,
    ...(hint ? { hint } : {}),
    at,
    context: contextOf(o.store, pair.requestId, pair.listingKey),
  };
}

export type ReplyFiling =
  | { ok: true; recorded: boolean; unmatched: boolean; empty: false; review: AlertReplyReview }
  | { ok: true; recorded: false; unmatched: boolean; empty: true; review: null }
  | { ok: false; status: number; error: string };

/**
 * File one inbound reply as a pending review. Requires the flag and the reply secret. Never calls setMatchStatus or
 * addPendingReasonReview. A reply with no agent words and no outcome files nothing (empty). Callers run this inside exclusive().
 */
export function recordInboundAlertReply(mail: InboundReplyMail, o: { env?: Env; root?: string; now?: Date; sent?: readonly { requestId: string; listingKey: string }[] } = {}): ReplyFiling {
  const env = o.env ?? runtimeEnv();
  if (!alertReplyEnabled(env)) return { ok: false, status: 404, error: "Alert replies are not enabled." };
  const secret = alertReplySecret(env);
  if (!secret) return { ok: false, status: 503, error: "Alert reply secret is not set." };
  const root = o.root ?? defaultIntakeRoot();
  const store = new PeriskopeStore(root);
  const input = alertReplyInputOf(mail, { store, secret, domain: alertReplyDomain(env), now: o.now, sent: o.sent });
  if (!input) return { ok: true, recorded: false, unmatched: false, empty: true, review: null };
  const { row, recorded } = fileAlertReplyReview(root, input);
  return { ok: true, recorded, unmatched: !input.listingKey, empty: false, review: row };
}

export type WebhookResponse = { status: number; body: Record<string, unknown> };

/**
 * The reply webhook (POST /api/realty/automatch-alert-reply). Order: flag (404), secret (401), JSON (400), then the body: when the
 * envelope has an email_id and no text, GET it from the Received emails API (503 if that fails, so Resend retries), then file.
 * 200 { ok, recorded, unmatched } on success; recorded false means the same reply was already filed.
 */
export async function handleAlertReplyWebhook(
  request: Request,
  o: { env?: Env; root?: string; now?: Date; fetch?: SendFetch } = {},
): Promise<WebhookResponse> {
  const env = o.env ?? runtimeEnv();
  if (!alertReplyEnabled(env)) return { status: 404, body: { error: "Alert replies are not enabled." } };
  if (!webhookAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized." } };
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return { status: 400, body: { error: "Send JSON." } };
  }
  const mail = inboundMailOf(json);
  if (mail.emailId && !mail.text && !mail.html) {
    const got = await fetchReceivedEmail(mail.emailId, { env, fetch: o.fetch });
    if (!got.ok) return { status: 503, body: { error: "Could not read the reply yet. Resend will retry." } };
    mail.text = got.text;
    mail.html = got.html;
  }
  const filed = await exclusive(() => recordInboundAlertReply(mail, { env, root: o.root, now: o.now }));
  if (!filed.ok) return { status: filed.status, body: { error: filed.error } };
  if (filed.empty) return { status: 200, body: { ok: true, recorded: false, empty: true } };
  return { status: 200, body: { ok: true, recorded: filed.recorded, unmatched: filed.unmatched } };
}

export function demandContextFromAsk(ask: {
  area?: string | null;
  beds?: number | null;
  bedsMax?: number | null;
  type?: string | null;
  listingType?: "sale" | "rent" | null;
  budget?: number | null;
  currency?: string | null;
  senderPhone?: string | null;
  originalText?: string | null;
  title?: string;
  areaGuess?: boolean;
}, listing: { title?: string | null; area?: string | null; areaGuess?: boolean; fingerprint?: string }): FeedbackContext {
  return {
    title: listing.title ?? "a listing",
    askArea: ask.areaGuess ? null : (ask.area ?? null),
    listingArea: listing.areaGuess ? null : (listing.area ?? null),
    fingerprint: listing.fingerprint ?? "",
    askSender: phoneTail(ask.senderPhone),
    askText: (ask.originalText ?? "").replace(/\+?\d[\d\s().-]*\d/g, (m) => (m.replace(/\D/g, "").length >= 7 ? "[number]" : m)).slice(0, 240) || null,
    askBeds: ask.beds ?? null,
    askBedsMax: ask.bedsMax ?? null,
    askType: ask.type ?? null,
    askListingType: ask.listingType ?? null,
    askBudget: ask.budget ?? null,
    askCurrency: ask.currency ?? null,
  };
}

export type { ParsedAlertReply };
