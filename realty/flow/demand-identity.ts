import { ASK_FOLD_DAYS, sameDemandAsk, type AskFacts } from "./ask-match.ts";
import { isOwnAgentListing } from "./agent-identity.ts";
import type { FeedbackReason, MatchStatus } from "./match-status.ts";

/**
 * When two WhatsApp demand posts are the same request, and when an outcome on one pair should stop later alerts
 * for a similar request on the same listing. Used by Automatch folding, the alert planner, and the digest.
 * Portable: no node:*, no next, no bare process.
 *
 * Same request when the parsed criteria match (sameDemandAsk) and either the same sender (phone) posted both,
 * or the message text is near-identical (a cross-group repost with a missing sender still folds). Different
 * people asking for the same thing stay separate: a second buyer is not hidden by the first.
 *
 * The fold window is ASK_FOLD_DAYS (14), measured from each ask's last-seen (or posted) time.
 */

/** Outcomes that mean the agent has already dealt with this listing against this kind of request. */
export const OUTCOME_SUPPRESSES_ALERT: readonly MatchStatus[] = ["contacted", "viewing-booked", "already-in-touch", "closed"];

const DAY_MS = 86_400_000;

/** The phones as digits, last 7, so +1868… and 868… agree. Short or empty values never match. */
export function phoneTail(raw: string | null | undefined): string | null {
  const d = (raw ?? "").replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-7) : null;
}

export function sameSender(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = phoneTail(a);
  const y = phoneTail(b);
  return !!x && x === y;
}

/** Lowercase, strip punctuation and URLs, collapse space. Empty after that is not a text. */
export function normalizeAskText(raw: string | null | undefined): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Near-identical WhatsApp text: the same after normalizing, or one contains the other once both are
 * at least NEAR_TEXT_MIN characters (a short "3 bed west" must not fold everything).
 */
export const NEAR_TEXT_MIN = 40;

export function nearDuplicateText(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeAskText(a);
  const y = normalizeAskText(b);
  if (!x || !y) return false;
  if (x.length < NEAR_TEXT_MIN || y.length < NEAR_TEXT_MIN) return false;
  if (x === y) return true;
  return x.includes(y) || y.includes(x);
}

export type DemandIdentity = AskFacts & {
  sender?: string | null;
  text?: string | null;
  at?: string | null;
};

export function withinFoldWindow(a: string | null | undefined, b: string | null | undefined, nowMs?: number): boolean {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) return Math.abs(ta - tb) <= ASK_FOLD_DAYS * DAY_MS;
  if (nowMs != null && Number.isFinite(ta)) return Math.abs(nowMs - ta) <= ASK_FOLD_DAYS * DAY_MS;
  if (nowMs != null && Number.isFinite(tb)) return Math.abs(nowMs - tb) <= ASK_FOLD_DAYS * DAY_MS;
  // No times: still allow a same-sender or same-text fold (the caller already decided they look the same).
  return true;
}

/** The same WhatsApp request: same criteria, and the same person or near-identical text. The 14-day window is applied unless `window` is false (Automatch page folding of already-current pairs). */
export function sameDemandIdentity(a: DemandIdentity, b: DemandIdentity, nowMs?: number, o: { window?: boolean } = {}): boolean {
  if (!sameDemandAsk(a, b)) return false;
  if (o.window !== false && !withinFoldWindow(a.at ?? null, b.at ?? null, nowMs)) return false;
  if (sameSender(a.sender, b.sender)) return true;
  // A near-identical message only folds a repost when at least one side has no sender (the number was
  // missing in one group). Two different people's numbers stay two demands, even with similar wording.
  if (phoneTail(a.sender) && phoneTail(b.sender)) return false;
  return nearDuplicateText(a.text, b.text);
}

export function demandIdentityOf(facts: AskFacts, extra: { sender?: string | null; text?: string | null; at?: string | null } = {}): DemandIdentity {
  return { ...facts, sender: extra.sender, text: extra.text, at: extra.at };
}

/** A firm or sender name that is clearly one of our agents, not a co-broke office. */
const OUR_FIRM = /\b(?:1\s*on\s*1|one\s*on\s*one)\s+(?:realt(?:or|y)|realty)\b|\b1on1\s*realt/i;

export function looksLikeOurFirm(raw: string | null | undefined): boolean {
  return OUR_FIRM.test((raw ?? "").trim());
}

/** True when the WhatsApp sender is a 1on1 agent (their CRM phone or an alt phone, or a 1on1 firm on the post). */
export function isOurAgentAsk(
  ask: { sender?: string | null; senderPhone?: string | null; firm?: string | null; senderName?: string | null },
  agents: readonly { phone?: string | null; altPhones?: readonly string[]; name?: string | null }[],
): boolean {
  const phone = ask.senderPhone || ask.sender || "";
  const tail = phoneTail(phone);
  if (tail && agents.some((a) => [a.phone, ...(a.altPhones ?? [])].some((p) => phoneTail(p) === tail))) return true;
  if (looksLikeOurFirm(ask.firm) || looksLikeOurFirm(ask.senderName)) return true;
  return false;
}

/**
 * True when the ask came from the agent who holds the listing: the same CRM agent as the listing's agentId, by phone (or an alt
 * phone) or email (agent-identity.ts). An agent asking for their own listing isn't a buyer, so Automatch leaves it out. Other 1on1
 * agents' asks, even from the same firm, are not this. Pure.
 */
export function isListingHolderAsk(
  sender: string | null | undefined,
  listingAgentId: number,
  agents: readonly { id: number; phone?: string | null; altPhones?: readonly string[]; email?: string | null }[],
): boolean {
  return isOwnAgentListing({ phone: sender }, listingAgentId, agents);
}

/** An outcome on this listing that should stop a later similar alert. */
export function outcomeSuppressesAlert(status: MatchStatus, reason?: FeedbackReason | null): boolean {
  if ((OUTCOME_SUPPRESSES_ALERT as readonly string[]).includes(status)) return true;
  // These Not-a-fit reasons also mean "don't email this listing against this kind of request again".
  if (
    status === "not-a-fit" &&
    (reason === "already-with-another-agent" ||
      reason === "another-1on1-agent" ||
      reason === "wrong-type-or-size" ||
      reason === "listing-unavailable" ||
      reason === "over-budget" ||
      reason === "client-unreachable")
  ) {
    return true;
  }
  return false;
}

/**
 * True when a later ask is the same requester or a near-duplicate of an earlier one that already has an
 * outcome on this listing. A different sender with only the same criteria (and different text) is a possible
 * second buyer and is not suppressed.
 */
export function isSuppressedSimilarAsk(
  listingKey: string,
  ask: DemandIdentity,
  rows: readonly { listingKey: string; requestId: string; status: MatchStatus; reason?: FeedbackReason | null }[],
  askOfRequest: (requestId: string) => DemandIdentity | null,
): boolean {
  return rows.some((r) => {
    if (r.listingKey !== listingKey) return false;
    if (!outcomeSuppressesAlert(r.status, r.reason)) return false;
    const other = askOfRequest(r.requestId);
    return !!other && sameDemandIdentity(ask, other);
  });
}
