import { createHmac, timingSafeEqual } from "node:crypto";
import { runtimeEnv, type Env } from "../flow/env.ts";
import {
  ALERT_REPLY_SECRET_FLAG,
  alertReplyAddress,
  alertReplyDomain,
  alertReplyEnabled,
  parseAlertReply,
  tokenFromAddress,
  tokensFromAddresses,
  type ParsedAlertReply,
} from "../flow/automatch-alert-reply.ts";
import { phoneTail } from "../flow/demand-identity.ts";
import type { FeedbackContext, StatusChange } from "../flow/match-status.ts";
import { defaultIntakeRoot } from "./requests.ts";
import { PeriskopeStore } from "./periskope-store.ts";

/**
 * Inbound replies to Auto-Match alerts: verify the webhook, recover the pair from the Reply-To token,
 * parse the outcome, and write it to the match-status store. No email is sent from here. Off unless
 * AUTOMATCH_ALERT_REPLY_ENABLED=1. Never uses the 1on1realtors.com root as a receiving domain.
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
  from?: string | null;
  to?: string | string[] | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
};

/** Resend's email.received payload, or a plain { from, to, subject, text } body. */
export function inboundMailOf(body: unknown): InboundReplyMail {
  if (!body || typeof body !== "object") return {};
  const root = body as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : root) as Record<string, unknown>;
  const email = (data.email && typeof data.email === "object" ? data.email : data) as Record<string, unknown>;
  const to = email.to ?? data.to ?? root.to;
  return {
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

export type ReplyRecordResult =
  | { ok: true; recorded: boolean; change: StatusChange }
  | { ok: false; status: number; error: string };

export function recordAlertReply(
  mail: InboundReplyMail,
  o: { env?: Env; root?: string; now?: Date; sent?: readonly { requestId: string; listingKey: string }[] } = {},
): ReplyRecordResult {
  const env = o.env ?? runtimeEnv();
  if (!alertReplyEnabled(env)) return { ok: false, status: 404, error: "Alert replies are not enabled." };
  const secret = alertReplySecret(env);
  if (!secret) return { ok: false, status: 503, error: "Alert reply secret is not set." };
  const domain = alertReplyDomain(env);
  const tokens = tokensFromAddresses(mail.to, domain);
  if (!tokens.length) {
    const fallback = tokenFromAddress(Array.isArray(mail.to) ? mail.to[0] : mail.to ?? "");
    if (fallback) tokens.push(fallback);
  }
  if (!tokens.length) return { ok: false, status: 400, error: "No reply token on the To address." };
  const root = o.root ?? defaultIntakeRoot();
  const store = new PeriskopeStore(root);
  const sent = o.sent ?? store.automatchAlertSentRows();
  let pair: { requestId: string; listingKey: string } | null = null;
  for (const token of tokens) {
    pair = listingKeyFromToken(token, sent, secret);
    if (pair) break;
  }
  if (!pair) return { ok: false, status: 404, error: "That reply does not match a sent alert." };
  const body = (mail.text ?? "").trim() || (mail.html ? htmlToText(mail.html) : "");
  const parsed = parseAlertReply(body, mail.subject ?? "");
  if (!parsed) return { ok: false, status: 422, error: "Could not read an outcome in the reply." };
  const by = (mail.from ?? "").trim() || null;
  const at = (o.now ?? new Date()).toISOString();
  const change: StatusChange = {
    requestId: pair.requestId,
    listingKey: pair.listingKey,
    status: parsed.status,
    by,
    at,
    reason: parsed.reason,
    note: parsed.note,
  };
  const { changed } = store.setMatchStatus(change);
  return { ok: true, recorded: changed, change };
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
