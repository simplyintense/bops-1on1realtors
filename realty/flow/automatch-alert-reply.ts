import { FEEDBACK_REASONS, MATCH_STATUSES, REASON_LABEL, STATUS_LABEL, type FeedbackReason, type MatchStatus } from "./match-status.ts";
import type { Env } from "./env.ts";

/**
 * Agents can reply to an Auto-Match alert with an outcome and reason; this module parses the reply
 * and names the Reply-To address. Receiving is off until AUTOMATCH_ALERT_REPLY_ENABLED=1, and that
 * flag must stay off until MX for the reply subdomain exists. Never enable receiving on the
 * 1on1realtors.com root domain (that would break Google Workspace mail).
 *
 * Portable: no node:*, no next, no bare process.
 */

/** Flip to "1" only after MX for the reply subdomain is in place. Default off. */
export const ALERT_REPLY_ENABLED_FLAG = "AUTOMATCH_ALERT_REPLY_ENABLED";
/** Subdomain that would receive replies. Never the 1on1realtors.com root. */
export const ALERT_REPLY_DOMAIN_FLAG = "AUTOMATCH_ALERT_REPLY_DOMAIN";
export const ALERT_REPLY_DOMAIN_DEFAULT = "reply.1on1realtors.com";
/** Shared secret for the inbound webhook (and for signing the Reply-To token). */
export const ALERT_REPLY_SECRET_FLAG = "AUTOMATCH_ALERT_REPLY_SECRET";
export const ALERT_REPLY_LOCAL_PREFIX = "am";

/** MX AWS Bot would add for the subdomain only — never on the root. */
export const ALERT_REPLY_DNS_REQUIRED = {
  type: "MX",
  host: "reply",
  name: "reply.1on1realtors.com",
  priority: 10,
  value: "inbound.resend.com",
  note: "Add this MX on the reply subdomain only. Do not enable Resend receiving, or change MX, on 1on1realtors.com itself (Google Workspace uses that). After the record is live, add reply.1on1realtors.com as a receiving domain in Resend, point the Resend inbound webhook at https://bop.1on1realtors.com/api/realty/automatch-alert-reply, set AUTOMATCH_ALERT_REPLY_SECRET and RESEND_RECEIVING_API_KEY (a key that can read received mail; the webhook carries no body), then AUTOMATCH_ALERT_REPLY_ENABLED=1.",
} as const;

export function alertReplyEnabled(env: Env = {}): boolean {
  return (env[ALERT_REPLY_ENABLED_FLAG] ?? "") === "1";
}

export function alertReplyDomain(env: Env = {}): string {
  const raw = (env[ALERT_REPLY_DOMAIN_FLAG] ?? "").trim().toLowerCase();
  // Refuse the root domain even if someone sets the flag that way.
  if (!raw || raw === "1on1realtors.com" || raw === "@" || raw === ".") return ALERT_REPLY_DOMAIN_DEFAULT;
  return raw.replace(/^@/, "");
}

export function alertReplyAddress(token: string, domain: string = ALERT_REPLY_DOMAIN_DEFAULT): string {
  const t = token.trim().toLowerCase();
  return `${ALERT_REPLY_LOCAL_PREFIX}+${t}@${domain}`;
}

/** The token from a To address such as am+abc123@reply.1on1realtors.com, or null. */
export function tokenFromAddress(raw: string | null | undefined, domain?: string): string | null {
  const addr = (raw ?? "").trim().toLowerCase();
  const m = addr.match(/(?:^|<|,|;|\s)([a-z0-9._+-]+)@([^>\s,;]+)/);
  if (!m) return null;
  const local = m[1];
  const host = m[2];
  if (domain && host !== domain.toLowerCase()) return null;
  // Never treat a root-domain address as a reply token, even if it uses plus-addressing.
  if (host === "1on1realtors.com") return null;
  const prefix = `${ALERT_REPLY_LOCAL_PREFIX}+`;
  if (!local.startsWith(prefix)) return null;
  const token = local.slice(prefix.length).replace(/[^a-z0-9]/g, "");
  return token.length >= 8 ? token : null;
}

export function tokensFromAddresses(to: string | readonly string[] | null | undefined, domain?: string): string[] {
  const list: string[] = Array.isArray(to) ? [...to] : String(to ?? "").split(/[,;]/);
  const out: string[] = [];
  for (const item of list) {
    const t = tokenFromAddress(item, domain);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export type ParsedAlertReply = {
  status: MatchStatus;
  reason?: FeedbackReason;
  note: string | null;
};

const STATUS_PHRASES: readonly { status: MatchStatus; pattern: RegExp }[] = [
  { status: "viewing-booked", pattern: /\bviewing\s+booked\b|\bbooked\s+a\s+viewing\b|\bviewing\s+is\s+booked\b/i },
  { status: "already-in-touch", pattern: /\balready\s+in\s+touch\b|\balready\s+speaking\b|\balready\s+working\s+with\s+(?:the\s+)?client\b/i },
  { status: "contacted", pattern: /\bcontacted\b|\bi\s+(?:called|texted|messaged|reached\s+out)\b|\breached\s+out\b/i },
  { status: "closed", pattern: /\bclosed\b|\bdeal\s+closed\b|\bagreed\s+to\s+(?:buy|rent|lease)\b/i },
  { status: "not-a-fit", pattern: /\bnot\s+(?:a\s+)?(?:good\s+)?fit\b|\bno\s+fit\b|\bdoesn'?t\s+fit\b|\bnot\s+interested\b|\bwrong\s+(?:area|type|size|budget)\b|\bunavailable\b|\bunreachable\b|\banother\s+(?:1\s*on\s*1|agent)\b/i },
];

const REASON_PHRASES: readonly { reason: FeedbackReason; pattern: RegExp }[] = [
  { reason: "another-1on1-agent", pattern: /\banother\s+1\s*on\s*1\s+agent\b|\bour\s+own\s+agent\b|\ba\s+1\s*on\s*1\s+agent\s+already\b/i },
  { reason: "already-with-another-agent", pattern: /\balready\s+(?:with|working\s+with)\s+another\s+agent\b|\banother\s+agent\b/i },
  { reason: "wrong-area", pattern: /\bwrong\s+area\b|\bnot\s+(?:the\s+)?(?:right|correct)\s+area\b/i },
  { reason: "over-budget", pattern: /\bover[\s-]?budget\b|\btoo\s+(?:expensive|much)\b|\babove\s+(?:the\s+)?budget\b/i },
  { reason: "wrong-type-or-size", pattern: /\bwrong\s+type(?:\s+or\s+size)?\b|\bwrong\s+size\b|\btoo\s+(?:small|big|large)\b/i },
  { reason: "client-not-interested", pattern: /\bclient\s+not\s+interested\b|\bnot\s+interested\b/i },
  { reason: "client-unreachable", pattern: /\bunreachable\b|\bcouldn'?t\s+reach\b|\bno\s+answer\b|\bno\s+reply\s+from\s+(?:the\s+)?client\b/i },
  { reason: "listing-unavailable", pattern: /\blisting\s+unavailable\b|\bunavailable\s+or\s+sold\b|\bno\s+longer\s+available\b|\bsold\b|\bwithdrawn\b/i },
  { reason: "other", pattern: /\bother\b/i },
];

const LABEL_STATUS: { status: MatchStatus; label: string }[] = MATCH_STATUSES.map((status) => ({ status, label: STATUS_LABEL[status].toLowerCase() }));
const LABEL_REASON: { reason: FeedbackReason; label: string }[] = FEEDBACK_REASONS.map((reason) => ({ reason, label: REASON_LABEL[reason].toLowerCase() }));

function firstLine(text: string): string {
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^on .+ wrote:?$/i.test(l) && !/^from:/i.test(l) && !/^>+/.test(l)) ?? "";
}

function stripQuote(text: string): string {
  const cut = text.search(/\n(?:on .+wrote:|>{1,2} |from: .+)/i);
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

/**
 * The agent's own words from the reply body (the quoted thread after "On … wrote:" is dropped). When the body has none,
 * the subject's own words (after "Re:", and not the alert's own subject). Empty when neither has any.
 */
export function agentWordsOf(body: string, subject = ""): string {
  return stripQuote(body.replace(/\r/g, "")) || agentSubjectOf(subject);
}

/** The subject without reply prefixes ("Re:", "Fwd:"). Empty for the alert's own subject, which is not the agent's words. */
export function agentSubjectOf(subject: string): string {
  const bare = subject.replace(/^\s*(?:(?:re|fwd?|aw)\s*:\s*)+/i, "").trim();
  return /auto-match alert/i.test(bare) ? "" : bare;
}

/**
 * Read an outcome (and a Not-a-fit reason) from a reply's subject and body.
 * Looks at the agent's own words first (quoted thread stripped). Returns null when nothing is clear.
 */
export function parseAlertReply(body: string, subject = ""): ParsedAlertReply | null {
  const own = stripQuote(body);
  const hay = `${subject}\n${own}`.trim();
  if (!hay) return null;

  let status: MatchStatus | null = null;
  const head = `${subject}\n${firstLine(own)}`.toLowerCase();
  for (const { status: s, label } of LABEL_STATUS) {
    if (head.includes(label) || new RegExp(`^\\s*${s.replace(/-/g, "[-\\s]")}\\b`, "i").test(head)) {
      status = s;
      break;
    }
  }
  if (!status) {
    for (const { status: s, pattern } of STATUS_PHRASES) {
      if (pattern.test(hay)) {
        status = s;
        break;
      }
    }
  }
  if (!status) return null;

  let reason: FeedbackReason | undefined;
  if (status === "not-a-fit") {
    for (const { reason: r, label } of LABEL_REASON) {
      if (r === "other") continue;
      if (hay.toLowerCase().includes(label.toLowerCase())) {
        reason = r;
        break;
      }
    }
    if (!reason) {
      for (const { reason: r, pattern } of REASON_PHRASES) {
        if (pattern.test(hay)) {
          reason = r;
          break;
        }
      }
    }
    if (!reason) reason = "other";
  }

  const noteSource = own || subject;
  let note: string | null = noteSource.replace(/\s+/g, " ").trim();
  if (note.length > 280) note = note.slice(0, 280).trim();
  if (!note || note.toLowerCase() === (status && STATUS_LABEL[status].toLowerCase()) || (reason && note.toLowerCase() === REASON_LABEL[reason].toLowerCase())) {
    note = null;
  }
  return reason ? { status, reason, note } : { status, note };
}

/** The one line the alert can add, only when reply-by-email is actually on. */
export const ALERT_REPLY_FOOTER =
  "You can reply to this email with the outcome: Contacted, Viewing booked, Already in touch, Closed, or Not a fit (and a reason, for example Wrong area or Another 1on1 agent).";
