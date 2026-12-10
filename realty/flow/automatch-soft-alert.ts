import { digestRows, foldedAlertSiblings } from "./admin-digest.ts";
import { parseRegion } from "./areas.ts";
import {
  buildAutoMatchAlert,
  flagOn,
  handlingRows,
  indexAlertRows,
  requestAgeDays,
  type AlertBuildOpts,
  type AlertIndex,
  type AlertInput,
  type AlertSentRow,
  type AutoMatchAlert,
} from "./automatch-alert.ts";
import { bandOf } from "./automatch.ts";
import type { Env } from "./env.ts";
import { sizeUnconfirmedMayBeEmailed, type SizeHold } from "./size-gate.ts";

/**
 * The softer Auto-Match email: "potential match, budget not given". For a request that gives no budget figure ("market budget",
 * or nothing), the price cannot be scored, so it can never reach the strong band on price and never gets the ordinary alert. When the
 * rest of the request lines up, the holding agent gets one softer email instead of nothing (Chrystalle's choice on 3 Dec: an email,
 * not a page-only row, and only where the other key criteria line up, so agents are not flooded). It goes to the same To, CC and
 * BCC as a strong alert, once per request and listing, and is a separate record from the strong alerts (a pair that later becomes
 * strong is still emailed as strong).
 *
 * A pair is a candidate only when ALL of these hold (isSoftCandidate):
 *   - the request gives no budget figure (neither a ceiling nor a floor), and no price part can have been scored
 *   - it is not already strong (a strong pair keeps the ordinary alert only, never both) and is a FAIR row (50 or more)
 *   - its size is not unconfirmed: a pair with an unconfirmed size is emailed only when STRONG, so a FAIR one with an unconfirmed size is
 *     not a candidate ("size unconfirmed, fair only")
 *   - same area only: not nearby, not an umbrella region ("North West"), and not the Desk's own guess of the area
 *   - the sale or rent and the kind of place line up (the matcher's eligibility), and, when the request names bedrooms, the listing's
 *     bedrooms are known and inside the asked bedrooms (not one more)
 *   - the request was posted within SOFT_ALERT_MAX_AGE_DAYS (60) calendar days (AST)
 *   - the same rows the strong alert drops are dropped here: marked pairs, 1on1 agents asking, reposts of one demand, and any pair the
 *     square footage gate holds (size-gate.ts): a held pair is never emailed, strong or soft
 *
 * Off by default. Live sending needs AUTOMATCH_SOFT_ALERT_ENABLED and the ordinary AUTOMATCH_ALERT_ENABLED, plus a mail key.
 * AUTOMATCH_SOFT_ALERT_PREVIEW sends at most SOFT_PREVIEW_MAX of them, to the preview address only (no agent, no CC, no BCC), each
 * once, and marks nothing as sent, so turning live on later still emails every agent. With neither flag set nothing is sent or written.
 *
 * Portable: no node:*, no next, no bare process. Pure.
 */

/** Live switch for the softer email. Off unless "1" or "true". The ordinary AUTOMATCH_ALERT_ENABLED must be on too. */
export const SOFT_ALERT_ENABLED_FLAG = "AUTOMATCH_SOFT_ALERT_ENABLED";

/** Preview switch: the softer emails go to the preview address only. Off unless "1" or "true". Wins over the live switch. */
export const SOFT_ALERT_PREVIEW_FLAG = "AUTOMATCH_SOFT_ALERT_PREVIEW";

/** A request older than this many calendar days (AST) is not emailed softly. */
export const SOFT_ALERT_MAX_AGE_DAYS = 60;

/** The most previews sent in one run, so a first look is a handful, not the whole backlog. */
export const SOFT_PREVIEW_MAX = 5;

export const softAlertEnabled = (env: Env = {}): boolean => flagOn(env[SOFT_ALERT_ENABLED_FLAG]);
export const softAlertPreview = (env: Env = {}): boolean => flagOn(env[SOFT_ALERT_PREVIEW_FLAG]);

/** What the matcher knew of the pair's area: "same" (the asked place) or "nearby". Present on the node's Automatch rows. */
export type SoftInput = AlertInput & { areaRelation?: "same" | "nearby"; sizeHold?: SizeHold };

/** A softer-email record. "preview" went to the preview address only and does not count as sent. */
export type SoftSentKind = "sent" | "preview" | "suppressed";
export type SoftSentRow = { requestId: string; listingKey: string; listingId?: string; at: string; kind: SoftSentKind };

const postedOf = (r: SoftInput): string => r.ask.postedAt ?? r.ask.lastSeenAt;

/** Why a pair is, or is not, a candidate for the softer email. `null` is a candidate; otherwise the first rule it fails. Pure. */
export function softCandidateMiss(r: SoftInput, now: Date): string | null {
  if (!r.ask.postId) return "no request id";
  if (r.ourAgent) return "a 1on1 agent's own ask";
  if (r.sizeHold) return r.sizeHold.kind === "review" ? "held for a check: may cover several clients" : r.sizeHold.kind === "use" ? "held for the kind of space check" : "held for the square footage check";
  const band = bandOf(r.score);
  if (band === "strong") return "already strong";
  if (band !== "fair") return "below fair";
  if (r.sizeUnknown && !sizeUnconfirmedMayBeEmailed(band)) return "size unconfirmed, fair only";
  if (r.ask.budget != null) return "has a budget";
  if (r.areaRelation !== "same") return "not the same area";
  if (r.ask.areaGuess) return "area is a guess";
  if (!r.ask.area || parseRegion(r.ask.area)) return "a region, not a place";
  const askedBeds = r.ask.beds;
  if (askedBeds != null) {
    const beds = r.listing.beds;
    if (!beds) return "listing beds unknown";
    if (beds < askedBeds || beds > (r.ask.bedsMax ?? askedBeds)) return "beds do not fit";
  }
  const age = requestAgeDays(postedOf(r), now);
  if (age == null) return "posted date unreadable";
  if (age < 0 || age > SOFT_ALERT_MAX_AGE_DAYS) return `older than ${SOFT_ALERT_MAX_AGE_DAYS} days`;
  return null;
}

export const isSoftCandidate = (r: SoftInput, now: Date): boolean => softCandidateMiss(r, now) === null;

/** The softer emails for these rows: one per request and listing, reposts folded, marked and 1on1-agent rows left out. */
export function buildSoftAutoMatchAlerts(
  rows: readonly SoftInput[],
  o: AlertBuildOpts & { allowlist?: readonly string[] },
): { alerts: AutoMatchAlert[]; siblings: { requestId: string; listingKey: string }[] } {
  const include = (r: SoftInput) => isSoftCandidate(r, o.now);
  const kept = digestRows(rows, o.statuses, include, o.handled);
  const used = new Set<string>();
  const built = kept.map((r) => buildAutoMatchAlert(r, { ...o, soft: true, usedSubjects: used }));
  const allow = o.allowlist ?? [];
  const alerts = allow.length ? built.filter((a) => allow.includes(a.to.trim().toLowerCase())) : built;
  return { alerts, siblings: foldedAlertSiblings(rows, kept, o.statuses, include) };
}

export type SoftPlan = {
  /** Live: would be emailed to the holding agent, then recorded as sent. */
  send: AutoMatchAlert[];
  /** Preview: would be sent to the preview address only (not yet previewed, and not sent). Capped at SOFT_PREVIEW_MAX. */
  preview: AutoMatchAlert[];
  /** Already handled: previously sent, suppressed, or (preview) previewed. */
  skip: AutoMatchAlert[];
  /** Left out because the ordinary strong alert for this pair already went out. */
  alreadyStrong: AutoMatchAlert[];
};

/** The softer record that handles an alert: its own key, a folded post id's key, or its CRM listing id (handlingRows). A sent record wins. */
function priorSoft(a: { requestId: string; listingKey: string; listingId?: string; foldedPostIds?: string[] }, idx: AlertIndex<SoftSentRow>): SoftSentRow | undefined {
  const found = handlingRows(a, idx);
  return found.find((r) => r.kind === "sent") ?? found.find((r) => r.kind === "suppressed") ?? found[0];
}

/**
 * What to do with the softer emails, given the softer records and the strong ones. A pair already emailed as strong is left out
 * (never both). Live: send each pair with no softer record, or only a preview. Preview: the pairs with no record at all, newest
 * request first, at most SOFT_PREVIEW_MAX. A preview never counts as sent. Pure.
 */
export function planSoftDispatch(
  alerts: readonly AutoMatchAlert[],
  soft: readonly SoftSentRow[],
  strong: readonly AlertSentRow[],
  o: { live: boolean; preview: boolean },
): SoftPlan {
  const idx = indexAlertRows(soft);
  const strongIdx = indexAlertRows(strong.filter((r) => r.kind === "sent"));
  const plan: SoftPlan = { send: [], preview: [], skip: [], alreadyStrong: [] };
  for (const a of alerts) {
    if (handlingRows(a, strongIdx).length) {
      plan.alreadyStrong.push(a);
      continue;
    }
    const prev = priorSoft(a, idx);
    if (o.preview) {
      if (prev) plan.skip.push(a);
      else plan.preview.push(a);
      continue;
    }
    if (prev && prev.kind !== "preview") plan.skip.push(a);
    else if (o.live) plan.send.push(a);
    else plan.skip.push(a);
  }
  plan.preview = plan.preview.slice(0, SOFT_PREVIEW_MAX);
  return plan;
}

/** The preview copy of a softer email: the same words, to the preview address only, with a plain first line and no CC or BCC. */
export function softPreviewOf(a: AutoMatchAlert, to: string): AutoMatchAlert {
  const note = `Preview only. This would go to ${a.toName === "Office" ? "the office" : a.toName}, the agent who holds the listing. It has not been sent to them.`;
  return {
    ...a,
    to,
    cc: [],
    bcc: [],
    subject: `[PREVIEW] ${a.subject}`,
    text: `${note}\n\n${a.text}`,
    html: a.html.replace("<body>", `<body>\n<p><em>${note}</em></p>`),
  };
}

/** A stable Resend Idempotency-Key for one softer email, apart from the strong alert's for the same pair. */
export function softIdempotencyKey(requestId: string, listingKey: string): string {
  return `automatch-soft-alert:${requestId}:${listingKey}`.replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 256);
}
