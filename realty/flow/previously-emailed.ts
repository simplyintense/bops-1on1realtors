import { isEmailedAlertRow, type AlertSentRow } from "./automatch-alert.ts";
import { ourListingKey } from "./agent-feedback.ts";
import { FAIR, STRONG, bandOf, requestOf, type AutomatchAsk } from "./automatch.ts";
import { askLine, canSeeLead, leadCardId, type LeadInput } from "./automatch-leads.ts";
import { bedsFit, fitsOurListing } from "./live-match.ts";
import { listingTitleUnavailable } from "./live-crm.ts";
import { followUpsOf, isHidden, REASON_LABEL, STATUS_LABEL, type FollowUp, type StatusRow } from "./match-status.ts";
import { listingTypeWord, shortListingTitle } from "./listing-title.ts";
import type { Listing } from "./source.ts";

/**
 * "Previously emailed": the Auto-Match alerts that went out and whose match is no longer an active strong match, each with the
 * plain-words reason, so an agent can still see what they were sent and why it dropped off. Display only: nothing here sends,
 * and the alert planner (planAlertDispatch) still skips every pair that was already sent, so a dropped match is never emailed again.
 *
 * A sent alert is "active" while its pair is still a strong row that has not been marked not a fit or closed. Anything else is listed:
 * the pair fell to fair, the listing was sold, withdrawn or taken off the CRM, the request was set aside or changed, or the agent
 * marked it. Reasons are in the agent's words: no group names, no staff copy lists, nothing about how the matching is run.
 *
 * Visibility is the lead cards' rule (canSeeLead): an owner sees every row, anyone else only the listings they hold now. A listing
 * that is gone from the CRM has no holder, so only an owner sees it. Portable: no node:*, no next, no bare process. Pure.
 */

export type PreviouslyReasonCode =
  | "marked"
  | "listing-gone"
  | "listing-sold"
  | "listing-unavailable"
  | "request-gone"
  | "request-set-aside"
  | "request-unmatchable"
  | "type-changed"
  | "beds-changed"
  | "price-or-kind"
  | "now-fair"
  | "fell-below";

export type PreviouslyEmailedRow = {
  requestId: string;
  listingKey: string;
  /** The first time the alert went out (ISO). */
  sentAt: string;
  listingTitle: string;
  /** The ask in plain words (askLine); "" when the request is no longer on file. */
  ask: string;
  agentId: number | null;
  agentName: string | null;
  reasonCode: PreviouslyReasonCode;
  /** Why the match is no longer active, in plain words. */
  reason: string;
  /** The agent's own mark, when there is one ("Not a fit · Over budget"), else null. */
  outcomeLabel: string | null;
  /** The Desk card id of the pair, set only when the pair still has a card (a marked, still-strong pair). */
  cardId: string | null;
};

/** One current Automatch row, as far as this module needs it. */
export type PreviouslyPair = { score: number; listingKey: string; ask: { postId: string | null }; foldedPostIds?: string[] };

/** One stored request: its display facts, its record status, and the ask the matcher reads (null when it cannot be matched). */
export type PreviouslyAsk = { lead: LeadInput["ask"]; status: string | null; matchable: AutomatchAsk | null };

export type PreviouslyInput = {
  sent: readonly AlertSentRow[];
  /** Current Automatch rows (FAIR and above, after folding). */
  pairs: readonly PreviouslyPair[];
  /** Every CRM listing, any status. */
  listings: readonly Listing[];
  /** The CRM agents' names by id. */
  agentNames: ReadonlyMap<number, string>;
  /** Stored requests by post id (every message id of a record maps to it). */
  asks: ReadonlyMap<string, PreviouslyAsk>;
  statuses: readonly StatusRow[];
  me: { owner: boolean; agentId: number | null };
  /** The owner's ?agent= filter: one agent's id, "unassigned", or null for all. Ignored for anyone else. */
  agentFilter?: number | "unassigned" | null;
};

/** Plain-words reasons. Kept in one place so the copy is easy to read and to test. */
export const PREVIOUSLY_REASON: Record<Exclude<PreviouslyReasonCode, "marked" | "now-fair" | "fell-below">, string> = {
  "listing-gone": "The listing is no longer on our listings.",
  "listing-sold": "The listing has been sold or rented.",
  "listing-unavailable": "The listing is no longer available (withdrawn, on hold or under offer).",
  "request-gone": "The request has changed or is no longer on file.",
  "request-set-aside": "The request was set aside, so it is no longer matched.",
  "request-unmatchable": "The request no longer has the area or the sale or rent detail needed to match it.",
  "type-changed": "The request is now for the other of sale or rent.",
  "beds-changed": "The listing's bedrooms no longer fit the request.",
  "price-or-kind": "The listing's price or kind of property no longer fits the request.",
};

const holderOf = (l: Listing): number | null => (l.agentId > 0 ? l.agentId : null);

function outcomeOf(f: FollowUp | null): string | null {
  if (!f) return null;
  return f.reason ? `${STATUS_LABEL[f.status]} · ${REASON_LABEL[f.reason]}` : STATUS_LABEL[f.status];
}

/**
 * Why a sent alert's pair is not an active strong row, for a listing that is still active and a request that can still be matched.
 * Reads the same eligibility rules the matcher does (fitsOurListing), so the reason names a rule that really changed.
 */
function fitReason(ask: AutomatchAsk, l: Listing): PreviouslyReasonCode {
  const r = requestOf(ask);
  if (l.listingType !== (r.intent === "rent" ? "rent" : "sale")) return "type-changed";
  if (!bedsFit(r, l.beds)) return "beds-changed";
  if (!fitsOurListing(r, l)) return "price-or-kind";
  return "fell-below";
}

/**
 * The sent alerts that are no longer active strong matches, newest first, for this viewer. A sent alert is keyed by its request
 * id and listing key; a repost folded under another request still finds its row (foldedPostIds). Rows for the same listing and the
 * same words of request are shown once.
 */
export function previouslyEmailed(o: PreviouslyInput): PreviouslyEmailedRow[] {
  const sentFirst = new Map<string, AlertSentRow>();
  for (const r of o.sent) {
    // A skip-reason row is kind "sent" too, but nothing was emailed for it, so it is not listed as an alert that went out.
    if (!isEmailedAlertRow(r)) continue;
    const k = `${r.requestId}|${r.listingKey}`;
    const prev = sentFirst.get(k);
    if (!prev || Date.parse(r.at) < Date.parse(prev.at)) sentFirst.set(k, r);
  }
  const pairBy = new Map<string, PreviouslyPair>();
  for (const p of o.pairs) {
    for (const id of [p.ask.postId, ...(p.foldedPostIds ?? [])]) {
      if (id && !pairBy.has(`${id}|${p.listingKey}`)) pairBy.set(`${id}|${p.listingKey}`, p);
    }
  }
  const listingBy = new Map<string, Listing>();
  for (const l of o.listings) {
    const k = ourListingKey(l);
    if (!listingBy.has(k)) listingBy.set(k, l);
  }
  const filter = o.me.owner ? (o.agentFilter ?? null) : null;
  const out: PreviouslyEmailedRow[] = [];
  const seen = new Set<string>();
  const sorted = [...sentFirst.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.requestId.localeCompare(b.requestId) || a.listingKey.localeCompare(b.listingKey));
  for (const s of sorted) {
    const listing = listingBy.get(s.listingKey) ?? null;
    const agentId = listing ? holderOf(listing) : null;
    if (!canSeeLead(o.me, agentId)) continue;
    if (filter != null && (filter === "unassigned" ? agentId != null : agentId !== filter)) continue;
    const ask = o.asks.get(s.requestId) ?? null;
    const pair = pairBy.get(`${s.requestId}|${s.listingKey}`) ?? null;
    const follow = followUpsOf(o.statuses, s.requestId)[s.listingKey] ?? null;
    const marked = isHidden(follow ?? undefined);

    let code: PreviouslyReasonCode | null = null;
    if (pair && bandOf(pair.score) === "strong" && !marked) continue;
    if (!listing) code = "listing-gone";
    else if (listing.status === "sold") code = "listing-sold";
    else if (listing.status === "withdrawn" || listingTitleUnavailable(listing.title)) code = "listing-unavailable";
    else if (!ask) code = "request-gone";
    else if (ask.status === "parked" || ask.status === "ignored") code = "request-set-aside";
    else if (marked) code = "marked";
    else if (!ask.matchable) code = "request-unmatchable";
    else if (pair) code = "now-fair";
    else code = fitReason(ask.matchable, listing);

    const reason =
      code === "marked" ? `Marked ${STATUS_LABEL[follow!.status].toLowerCase()}.`
      : code === "now-fair" ? `The match is now a fair one (score ${pair!.score}), below the ${STRONG} needed for a strong match.`
      : code === "fell-below" ? `The match no longer scores high enough (below ${FAIR}).`
      : PREVIOUSLY_REASON[code];

    const view = listing
      ? { title: listing.title || "Listing", area: listing.area || null, beds: listing.beds || null, type: listingTypeWord(listing.title, listing.propertyKind), address: listing.address || null }
      : null;
    const title = view ? shortListingTitle(view) : "A listing no longer on our list";
    const askText = ask ? askLine(ask.lead) : "";
    const dupe = `${s.listingKey}|${askText}|${ask?.lead.senderName ?? ""}`;
    if (seen.has(dupe)) continue;
    seen.add(dupe);
    out.push({
      requestId: s.requestId,
      listingKey: s.listingKey,
      sentAt: s.at,
      listingTitle: title,
      ask: askText,
      agentId,
      agentName: agentId == null ? null : (o.agentNames.get(agentId) ?? `agent #${agentId}`),
      reasonCode: code,
      reason,
      outcomeLabel: outcomeOf(follow),
      cardId: pair && bandOf(pair.score) === "strong" ? leadCardId(s.requestId, s.listingKey) : null,
    });
  }
  return out;
}
