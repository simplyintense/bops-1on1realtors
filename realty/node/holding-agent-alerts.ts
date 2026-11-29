import { automatchAuthReply } from "./automatch-client.ts";
import { automatchRun, type AutomatchOpts, type AutomatchRow } from "./automatch.ts";
import { periskopeRoot } from "./periskope-root.ts";
import { PeriskopeStore, requestIdOf } from "./periskope-store.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { holdingAgentAlerts, type HoldingAgentAlert, type HoldingAlertPair, type HoldingListing } from "../flow/holding-agent-alerts.ts";
import { ourListingKey } from "../flow/agent-feedback.ts";
import { listingTypeWord } from "../flow/listing-title.ts";
import type { Listing } from "../flow/source.ts";
import type { SearchRow } from "./search-store.ts";
import type { LeadInput } from "../flow/automatch-leads.ts";
import type { SeamAgent } from "../flow/crm-seam.ts";

/**
 * GET /api/realty/holding-agent-alerts?email=<signed-in CRM email>: the 1on1 CRM's Recent Discussions read of Auto-Match
 * alerts that actually went out, for listings that email's CRM agent currently holds. A sent alert is kept even when its pair
 * is no longer on Automatch, and even when it already has a mark. Server to server, Authorization:
 * Bearer <BOPS_AUTOMATCH_TOKEN> (the same check as automatch-client). Not the Google session, and not the owner-all view.
 * Read only: does not write match-seen, does not record Contacted, does not send. A CRM that cannot be read fails closed
 * (503), so a failed load is never an empty list. An unknown or non-agent email is 200 with alerts: [] (they hold nothing).
 *   GET → 200 { ok, alerts } · 400 { error } · 401 { error } · 503 { error }
 */

export type AgentReply = { status: number; body: Record<string, unknown> };

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Current Automatch pairs as this GET reads them. The poster's number and the message body are dropped here, so a later spread
 * of the pair cannot put a phone or the WhatsApp text into the JSON.
 */
export function holdingPairsOf(rows: readonly AutomatchRow[]): HoldingAlertPair[] {
  const out: HoldingAlertPair[] = [];
  for (const row of rows) {
    const postId = row.ask.postId;
    if (!postId) continue;
    out.push({
      listingKey: row.listingKey,
      ask: {
        postId,
        area: row.ask.area,
        beds: row.ask.beds,
        ...(row.ask.bedsMax != null ? { bedsMax: row.ask.bedsMax } : {}),
        budget: row.ask.budget,
        ...(row.ask.budgetMin != null ? { budgetMin: row.ask.budgetMin } : {}),
        currency: row.ask.currency,
        type: row.ask.type,
        listingType: row.ask.listingType,
        lastSeenAt: row.ask.lastSeenAt,
        ...(row.ask.postedAt ? { postedAt: row.ask.postedAt } : {}),
        senderName: row.ask.senderName,
        firm: row.ask.firm,
        senderPhone: "",
        originalText: null,
      },
      listing: {
        title: row.listing.title,
        url: row.listing.url,
        price: row.listing.price,
        currency: row.listing.currency,
        ttdEquiv: row.listing.ttdEquiv,
        agentId: row.listing.agentId,
        agentName: row.listing.agentName,
        area: row.listing.area,
        beds: row.listing.beds,
        type: row.listing.type,
        address: row.listing.address,
      },
    });
  }
  return out;
}

/** CRM listings (any status) as this GET reads them. The holder is the listing's CRM agent, the same rule as Automatch. */
export function holdingListingsOf(listings: readonly Listing[], agents: readonly SeamAgent[]): HoldingListing[] {
  const names = new Map<number, string>(agents.flatMap((a) => (a.name ? [[a.id, a.name] as const] : [])));
  return listings.map((l) => {
    const holder = l.agentId > 0 ? l.agentId : null;
    return {
      listingKey: ourListingKey(l),
      listing: {
        title: l.title || "Listing",
        url: /^https?:\/\//i.test(l.url) ? l.url : null,
        price: l.price || null,
        currency: l.currency,
        ttdEquiv: l.ttdEquiv ?? null,
        agentId: holder,
        agentName: holder == null ? null : (names.get(holder) ?? `agent #${holder}`),
        area: l.area || null,
        beds: l.beds || null,
        type: listingTypeWord(l.title, l.propertyKind),
        address: l.address || null,
      },
    };
  });
}

/**
 * Stored asks as this GET reads them, including parked or ignored (the alert already went out). Every message id of the
 * record maps to the same ask, so the sent alert's request id still finds it. Number and message body are dropped.
 */
export function holdingAsksOf(rows: readonly SearchRow[]): LeadInput["ask"][] {
  const out: LeadInput["ask"][] = [];
  for (const d of rows) {
    const area = (d.area || d.development || "").trim();
    const listingType = d.listingType === "rent" ? "rent" : d.listingType === "sale" ? "sale" : null;
    if (!area || !listingType) continue;
    const ids = [...new Set(d.messageIds.map((m) => requestIdOf(m)).filter(Boolean))];
    for (const postId of ids) {
      out.push({
        postId,
        area,
        beds: d.beds,
        ...(d.bedsMax != null ? { bedsMax: d.bedsMax } : {}),
        budget: d.price,
        currency: d.currency?.toUpperCase() === "USD" ? "USD" : "TTD",
        type: d.type,
        listingType,
        lastSeenAt: d.lastSentAt,
        ...(d.firstSentAt ? { postedAt: d.firstSentAt } : {}),
        senderName: d.senderName,
        firm: d.firm,
        senderPhone: "",
        originalText: null,
      });
    }
  }
  return out;
}

export async function loadHoldingAgentAlerts(
  req: { authorization: string | null; email: string | null },
  env: Env = runtimeEnv(),
  o: AutomatchOpts = {},
): Promise<AgentReply> {
  const refused = automatchAuthReply(req.authorization, env);
  if (refused) return refused;
  const email = (req.email ?? "").trim().toLowerCase();
  if (!email || !EMAIL.test(email)) return { status: 400, body: { error: "email is required." } };

  const root = o.root ?? periskopeRoot(env);
  const now = o.now ?? new Date();
  let ran: Awaited<ReturnType<typeof automatchRun>>;
  try {
    ran = await automatchRun({ ...o, env, root, now });
  } catch {
    return { status: 503, body: { error: "Couldn't load Auto-Match alerts." } };
  }
  if (ran.result.crmText) return { status: 503, body: { error: "Couldn't load Auto-Match alerts." } };

  const store = new PeriskopeStore(root);
  const alerts: HoldingAgentAlert[] = holdingAgentAlerts(email, {
    agents: ran.agents,
    pairs: holdingPairsOf(ran.result.pairs),
    listings: holdingListingsOf(ran.listings, ran.agents),
    asks: holdingAsksOf(ran.demand),
    sent: store.automatchAlertSentRows(),
    statuses: store.matchStatuses(),
    now,
  });
  return { status: 200, body: { ok: true, alerts } };
}
