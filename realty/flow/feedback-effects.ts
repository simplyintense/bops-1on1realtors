import { demandIdentityOf, isOurAgentAsk, sameDemandIdentity, sameSender, type DemandIdentity } from "./demand-identity.ts";
import { askFactsOf, sortPairs, type AutomatchAsk, type AutomatchPair } from "./automatch.ts";
import { listingTtd } from "./live-match.ts";
import { ttdValue } from "./fx.ts";
import { ourListingKey } from "./agent-feedback.ts";
import { unavailableListingKeys, type StatusRow } from "./match-status.ts";

/**
 * Further effects of Not a fit (and listing-unavailable on a market listing), composed after
 * learnFromFeedback. This file does not change learnFromFeedback: the original three rules stay
 * as they are. Portable: no node:*, no next, no bare process.
 *
 *   wrong-type-or-size: drop this pair, and later asks on the same listing with the same type
 *     family and bedroom count (they would be the same kind of miss).
 *   already-with-another-agent / another-1on1-agent: drop this pair and later similar asks
 *     (same sender or near-duplicate text, same criteria) on that listing.
 *   over-budget: drop this pair, and later similar asks on that listing whose budget still
 *     does not cover the listing price.
 *   client-unreachable: drop this ask, and later same-sender similar asks, from matching
 *     (the listing can still match a different person).
 *   listing-unavailable: WhatsApp and market listings with this reason are hidden from live cards
 *     (unavailableListingKeys). CRM listings stay on learnFromFeedback's fingerprint rule, so a
 *     re-listing is not dropped again here.
 */

const TYPE_FAMILY: Record<string, string> = { house: "house", townhouse: "house" };
const typeKey = (t: string | null | undefined) => {
  const k = (t ?? "").trim().toLowerCase();
  return k ? (TYPE_FAMILY[k] ?? k) : "";
};

function sameTypeAndSize(a: AutomatchAsk, b: { type?: string | null; beds?: number | null; bedsMax?: number | null }): boolean {
  const bedsSame = (a.beds ?? null) === (b.beds ?? null) && (a.bedsMax ?? null) === (b.bedsMax ?? null);
  const ta = typeKey(a.type);
  const tb = typeKey(b.type);
  const typeSame = !ta || !tb || ta === tb;
  return bedsSame && typeSame;
}

function identityOf(ask: AutomatchAsk): DemandIdentity {
  return demandIdentityOf(askFactsOf(ask), { sender: ask.sender, text: ask.text, at: ask.postedAt ?? ask.lastSeenAt });
}

function identityFromContext(r: StatusRow): DemandIdentity | null {
  const c = r.context;
  if (!c?.askArea) return null;
  return demandIdentityOf(
    {
      area: c.askArea,
      development: null,
      beds: c.askBeds ?? null,
      bedsMax: c.askBedsMax ?? null,
      price: c.askBudget ?? null,
      currency: c.askCurrency ?? null,
      type: c.askType ?? null,
      listingType: c.askListingType ?? null,
    },
    { sender: c.askSender ?? null, text: c.askText ?? null },
  );
}

function stillOverBudget(ask: AutomatchAsk, listingPriceTtd: number): boolean {
  if (!listingPriceTtd || ask.budget == null) return true;
  return ttdValue(ask.budget, ask.currency) < listingPriceTtd;
}

export { unavailableListingKeys };

/**
 * The pairs after the further feedback rules. Call after learnFromFeedback. Best first.
 * postIdOf is the desk's request id for an Automatch ask id, or null.
 */
export function applyFurtherFeedback(
  pairs: readonly AutomatchPair[],
  rows: readonly StatusRow[],
  postIdOf: (askId: string) => string | null,
): AutomatchPair[] {
  const byRequest = new Map<string, AutomatchAsk>();
  for (const p of pairs) {
    const id = postIdOf(p.ask.id);
    if (id && !byRequest.has(id)) byRequest.set(id, p.ask);
  }
  const askOfRequest = (requestId: string): DemandIdentity | null => {
    const ask = byRequest.get(requestId);
    if (ask) return identityOf(ask);
    const row = rows.find((r) => r.requestId === requestId);
    return row ? identityFromContext(row) : null;
  };

  const typeSize: StatusRow[] = [];
  const similarAgent: StatusRow[] = [];
  const overBudget: StatusRow[] = [];
  const unreachable: StatusRow[] = [];
  const exactDrop = new Set<string>();

  for (const r of rows) {
    if (r.status !== "not-a-fit" && r.reason !== "listing-unavailable") continue;
    if (r.reason === "wrong-type-or-size") typeSize.push(r);
    if (r.reason === "already-with-another-agent" || r.reason === "another-1on1-agent") similarAgent.push(r);
    if (r.reason === "over-budget") overBudget.push(r);
    if (r.reason === "client-unreachable") unreachable.push(r);
    if (
      r.reason === "wrong-type-or-size" ||
      r.reason === "already-with-another-agent" ||
      r.reason === "another-1on1-agent" ||
      r.reason === "over-budget" ||
      r.reason === "client-unreachable"
    ) {
      exactDrop.add(`${r.requestId}|${r.listingKey}`);
    }
  }

  const out: AutomatchPair[] = [];
  for (const p of pairs) {
    const key = ourListingKey(p.listing);
    const postId = postIdOf(p.ask.id);
    // listing-unavailable for CRM listings is learnFromFeedback's fingerprint rule; do not re-drop a re-listing here.
    if (postId && exactDrop.has(`${postId}|${key}`)) continue;
    const ident = identityOf(p.ask);

    if (typeSize.some((r) => r.listingKey === key && (() => {
      const other = byRequest.get(r.requestId);
      return other ? sameTypeAndSize(p.ask, other) : sameTypeAndSize(p.ask, { type: r.context?.askType, beds: r.context?.askBeds, bedsMax: r.context?.askBedsMax });
    })())) continue;

    if (similarAgent.some((r) => {
      if (r.listingKey !== key) return false;
      const other = askOfRequest(r.requestId);
      return !!other && sameDemandIdentity(ident, other);
    })) continue;

    if (overBudget.some((r) => {
      if (r.listingKey !== key) return false;
      const other = askOfRequest(r.requestId);
      if (!other) return postId === r.requestId;
      if (!sameDemandIdentity(ident, other)) return false;
      return stillOverBudget(p.ask, listingTtd(p.listing));
    })) continue;

    if (unreachable.some((r) => {
      const other = askOfRequest(r.requestId);
      if (!other) return postId === r.requestId;
      // Same person (or the exact same request), similar brief: drop. A different person is kept.
      return sameSender(ident.sender, other.sender) && sameDemandIdentity(ident, other);
    })) continue;

    out.push(p);
  }
  return sortPairs(out);
}

export { isOurAgentAsk };
