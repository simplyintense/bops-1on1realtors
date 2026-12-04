import { agentIdOf } from "./automatch-scope.ts";
import { askLine, isStale, leadCardId, type LeadInput } from "./automatch-leads.ts";
import { isEmailedAlertRow, type AlertSentRow } from "./automatch-alert.ts";
import { shortListingTitle } from "./listing-title.ts";
import { REASON_LABEL, STATUS_LABEL, followUpsOf, type FollowUp, type StatusRow } from "./match-status.ts";

/**
 * The CRM Recent Discussions stream's read of Auto-Match alerts (item 6). Pure. One row per alert that actually went out
 * (kind "sent") on a listing the signed-in person currently holds. Never the owner-all view: a desk owner is still only the
 * listings their CRM agent id holds. Unassigned listings are nobody's here. A suppressed alert is not included. Nothing here
 * sends, writes, or records Contacted. No phone number, WhatsApp link, message body, or group name is in a row.
 *
 * Stale is the same two-hour rule as the daily email, measured from when the alert was sent, and only while there is no outcome.
 * Title and ask come from the current Automatch pair when there is one, else from the CRM listing and the stored ask. A sent
 * alert is still returned when the pair is no longer on Automatch (below fair, or the ask was parked), including once it has a
 * mark (Completed). It is omitted only when the listing is no longer on the CRM, so the holding agent cannot be named without
 * falling back to the owner-all view. Unassigned listings are still nobody's. A suppressed alert is not included.
 *
 * Portable: no node:*, no next, no bare process.
 */

/** The card id a hand-off may pass as `/realty/desk?card=`. The same shape leadCardId returns. */
export const LEAD_CARD_QUERY = /^lead-[0-9a-f]{24}-[0-9a-f]{8}$/;

export type HoldingAlertPair = {
  listingKey: string;
  ask: LeadInput["ask"];
  listing: LeadInput["listing"];
};

/** A CRM listing this GET may use when the pair is no longer on Automatch. */
export type HoldingListing = {
  listingKey: string;
  listing: LeadInput["listing"];
};

export type HoldingAgentAlert = {
  leadCardId: string;
  sentAt: string;
  listingTitle: string;
  ask: string;
  /** The CRM email of the agent who holds the listing, lower-cased. The CRM drops a row that does not name the signed-in person. */
  holdingAgentEmail: string;
  outcome: FollowUp["status"] | null;
  outcomeLabel: string | null;
  by: string | null;
  at: string | null;
  reason: FollowUp["reason"] | null;
  reasonLabel: string | null;
  stale: boolean;
};

/** The first time each pair's alert actually went out, oldest first. Suppressed rows never appear. */
export function firstSentByKey(rows: readonly AlertSentRow[]): AlertSentRow[] {
  const map = new Map<string, AlertSentRow>();
  for (const r of rows) {
    if (!isEmailedAlertRow(r)) continue;
    const k = `${r.requestId}|${r.listingKey}`;
    const prev = map.get(k);
    if (!prev || Date.parse(r.at) < Date.parse(prev.at) || (Date.parse(r.at) === Date.parse(prev.at) && r.requestId < prev.requestId)) {
      map.set(k, r);
    }
  }
  return [...map.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.requestId.localeCompare(b.requestId) || a.listingKey.localeCompare(b.listingKey));
}

/**
 * Alerts this email's CRM agent holds. `owner` is ignored on purpose. Each row names `holdingAgentEmail` from the listing's
 * CRM agent, never from the query alone. An email that is not a CRM agent, or has no agent id, gets an empty list, not every
 * alert.
 */
export function holdingAgentAlerts(
  email: string | null | undefined,
  o: {
    agents: readonly { id: number; email: string | null }[];
    pairs: readonly HoldingAlertPair[];
    /** CRM listings by listing key (active, sold or withdrawn). Used when there is no current pair. */
    listings?: readonly HoldingListing[];
    /** Stored asks by request id, phone and message body already dropped. Used when there is no current pair. */
    asks?: readonly LeadInput["ask"][];
    sent: readonly AlertSentRow[];
    statuses: readonly StatusRow[];
    now: Date;
  },
): HoldingAgentAlert[] {
  const agentId = agentIdOf(email, o.agents);
  if (agentId == null) return [];
  const emailOf = new Map<number, string>();
  for (const a of o.agents) {
    const e = (a.email ?? "").trim().toLowerCase();
    if (a.id != null && e && !emailOf.has(a.id)) emailOf.set(a.id, e);
  }
  const pairOf = new Map<string, HoldingAlertPair>();
  for (const p of o.pairs) {
    const id = p.ask.postId;
    if (!id) continue;
    const k = `${id}|${p.listingKey}`;
    if (!pairOf.has(k)) pairOf.set(k, p);
  }
  const listingOf = new Map<string, LeadInput["listing"]>();
  for (const l of o.listings ?? []) {
    if (!listingOf.has(l.listingKey)) listingOf.set(l.listingKey, l.listing);
  }
  const askOf = new Map<string, LeadInput["ask"]>();
  for (const a of o.asks ?? []) {
    const id = a.postId;
    if (!id || askOf.has(id)) continue;
    askOf.set(id, a);
  }
  const out: HoldingAgentAlert[] = [];
  for (const r of firstSentByKey(o.sent)) {
    const p = pairOf.get(`${r.requestId}|${r.listingKey}`);
    const listing = p?.listing ?? listingOf.get(r.listingKey);
    if (!listing) continue;
    if (listing.agentId == null || listing.agentId !== agentId) continue;
    const holdingAgentEmail = emailOf.get(listing.agentId);
    if (!holdingAgentEmail) continue;
    const ask = p?.ask ?? askOf.get(r.requestId) ?? null;
    const follow = followUpsOf(o.statuses, r.requestId)[r.listingKey] ?? null;
    out.push(holdingAlertOf(r, listing, ask, follow, o.now, holdingAgentEmail));
  }
  return out;
}

export function holdingAlertOf(
  r: AlertSentRow,
  listing: LeadInput["listing"],
  ask: LeadInput["ask"] | null,
  follow: FollowUp | null,
  now: Date,
  holdingAgentEmail: string,
): HoldingAgentAlert {
  return {
    leadCardId: leadCardId(r.requestId, r.listingKey),
    sentAt: r.at,
    listingTitle: shortListingTitle(listing),
    ask: ask ? askLine(ask) : "",
    holdingAgentEmail,
    outcome: follow?.status ?? null,
    outcomeLabel: follow ? STATUS_LABEL[follow.status] : null,
    by: follow?.by ?? null,
    at: follow?.at ?? null,
    reason: follow?.reason ?? null,
    reasonLabel: follow?.reason ? REASON_LABEL[follow.reason] : null,
    stale: isStale(r.at, follow, now),
  };
}

/** A `card` query value the desk may treat as the hash, or null. */
export function leadCardQueryOf(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  return LEAD_CARD_QUERY.test(s) ? s : null;
}
