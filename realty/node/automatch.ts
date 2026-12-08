import { dirname, join } from "node:path";
import { deskAdminAllowed, ownerAllowed } from "../../lib/gate.ts";
import { CachedAreaResolver, type AreaResolver } from "../flow/areas.ts";
import { askOf, automatchPairs, bandOf, dedupeCounts, FAIR, foldSameSenderPairs, isOwnListingAdvert, reapplyPenalties, type AutomatchAsk, type AutomatchGroup, type Band } from "../flow/automatch.ts";
import { applySizeGate, type FlexConfirm, type SizeHold } from "../flow/size-gate.ts";
import { heldForReview } from "../flow/review-holds.ts";
import { CRM_UNREACHABLE_TEXT, type CrmListingsState, type CrmReadiness, type CrmSeam, type SeamAgent } from "../flow/crm-seam.ts";
import { learnFromFeedback, ourListingKey, listingFingerprint } from "../flow/agent-feedback.ts";
import { applyFurtherFeedback } from "../flow/feedback-effects.ts";
import { isListingHolderAsk, isOurAgentAsk } from "../flow/demand-identity.ts";
import { parseAgentAltPhones, withAltPhones } from "../flow/agent-identity.ts";
import { listingTitleUnavailable } from "../flow/live-crm.ts";
import { agentAssignmentCounts, agentIdOf, applyOwnerAgentFilter, parseOwnerAgentFilter, recountBands, scopeAutomatchPairs, type AgentAssignmentCount } from "../flow/automatch-scope.ts";
import { listingTypeWord } from "../flow/listing-title.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { aliasesOf } from "../flow/knowledge.ts";
import { crmSeamFromEnv } from "./crm-shared.ts";
import { resolveAreaKnowledge } from "./area-knowledge-store.ts";
import { withTaught } from "../flow/taught-areas.ts";
import { areasFromEnv, AreaStore } from "./area-store.ts";
import { PeriskopeStore, requestIdOf } from "./periskope-store.ts";
import { periskopeRoot } from "./periskope-root.ts";
import { withSearchStore, type SearchRow } from "./search-store.ts";
import type { KnownTerm } from "../flow/knowledge.ts";
import type { Listing } from "../flow/source.ts";

/**
 * 1on1 CRM Automatch (app/realty/automatch, realty/cli/automatch.ts): WhatsApp demand from the search store matched against
 * our active CRM listings, with the scored pairs at 50 and above. Read only. The store is the search store (all groups, already
 * merged), the listings and agents come from the read-only CRM seam, and the rules are live matching's (flow/automatch.ts).
 * Nothing is sent, and nothing is written to the CRM. Never throws on a CRM failure: it's the honest notice and no pairs.
 */

export type AutomatchAskRow = AutomatchAsk & {
  senderName: string | null;
  /** The poster's agency as the store has it (SearchRow.firm), or null. */
  firm: string | null;
  senderPhone: string;
  /** The stored post's id for /realty/posts/[messageId] (requestIdOf), or null. */
  postId: string | null;
  /** The contact's WhatsApp message as posted (SearchRow.originalText), or null. No group name. */
  originalText?: string | null;
};

export type AutomatchRow = {
  score: number;
  band: Band;
  reason: string;
  /** The WhatsApp sender is a 1on1 agent: tagged on the page, not emailed as an alert. */
  ourAgent?: boolean;
  /** How the matcher placed the listing against the asked area: the same place, or a nearby one. Read by the softer "budget not given" email. */
  areaRelation?: "same" | "nearby";
  /** The square footage or kind-of-space gate holds this row for the agent to confirm before it is sent. Never emailed. */
  sizeHold?: SizeHold;
  /** The agent confirmed the client can go smaller, so this flex hold was sent instead: who and when (size-flex.ts). */
  sizeFlex?: FlexConfirm;
  /** The listing's size can't be compared (no floor area listed, or unclear): sent, scored lower by `points`, with this sentence (size-gate.ts). */
  sizeUnknown?: { points: number; text: string };
  ask: AutomatchAskRow;
  listing: {
    /** The CRM listing id (the alert records it, so a listing whose url comes or goes is still the same pair). */
    id?: string;
    title: string;
    /** The listing's own page when the CRM gives an http(s) url (the same rule as the desk's matches), else null. */
    url: string | null;
    area: string | null;
    price: number | null;
    currency: string;
    /** The CRM's TTD equivalent (price_ttd_equiv), or null. Shown next to a USD price. */
    ttdEquiv: number | null;
    beds: number | null;
    /** The listing's type word (apartment, townhouse, land…) from its title or the CRM's property kind, or null. */
    type: string | null;
    /** The listing's street address from the CRM, or null. */
    address: string | null;
    /** Raw furnishing from the CRM (`furnished_status`), or null. Parsed for the Desk label. */
    furnishing?: string | null;
    /** The holding agent's name; "agent #id" when the id is known but not named; null when unassigned. */
    agentName: string | null;
    /** The holding agent's CRM id; null when unassigned (the office's). */
    agentId: number | null;
    /** The listing's fingerprint (agent-feedback.ts listingFingerprint): its id, price, beds and type, as the feedback check reads it. */
    fingerprint: string;
    /** The area is a pending place guess: the page must not present it as a parsed fact. */
    areaGuess?: boolean;
    /** Staff-only: the listing's stored size is the smallest unit or lot. Never shown in an agent email. */
    sizeIsFrom?: true;
  };
  /** The listing's match key (match-status.ts listingKey), the same rule a live match's listing uses. */
  listingKey: string;
  /** Posts this row stands for: the sender's near-identical asks on this listing, folded (the sum of their sightings). */
  posts: number;
  /** How many asks this row folds (distinct), 1 when none are folded: "asked N times". */
  asked: number;
  /** The folded asks' stored post ids (requestIdOf, as postId), the row's own included, so a link to any folded copy finds the row. */
  foldedPostIds: string[];
};

export type AutomatchResult = {
  /** Demand records considered: all groups, minus parked and ignored. */
  demand: number;
  /** Of those, the asks that have a place and sale or rent (the only ones that can match). */
  asks: number;
  /** Active CRM listings read (0 when the CRM isn't connected or can't be reached). */
  listings: number;
  /** The honest CRM notice when our listings weren't read, else null. */
  crmText: string | null;
  /** Rows at 75 and above, after folding one sender's near-identical asks. */
  strong: number;
  /** Rows at 50 to 74, after folding. */
  fair: number;
  /** Pairs in each band before and after folding (the CLI prints both). */
  dedupe: { strong: { before: number; after: number }; fair: { before: number; after: number } };
  /** Rows at FAIR (50) and above, best first, one per ask record and listing (near-identical asks folded). */
  pairs: AutomatchRow[];
};

/** The hold on a stored request that may cover several clients (review-holds.ts): never emailed, the desk shows it for a check. */
const REVIEW_HOLD: SizeHold = { kind: "review", text: "This post looks like it covers several clients: check which request it is before sending" };

/**
 * `sizeGate: false` leaves the square footage check out (the dry-run comparison only, realty/cli/size-gate-dry-run.ts). Absent or true is
 * the desk's rule: a pair the gate excludes is dropped from every count and list, and a held one is marked.
 */
export type AutomatchOpts = { env?: Env; root?: string; seam?: CrmSeam; fetcher?: typeof fetch; areas?: AreaResolver; now?: Date; sizeGate?: boolean; reviewHeld?: readonly string[] };

/** What a signed-in staff member is shown: the matching run's totals, and the pairs they may see (scopeAutomatch). */
export type ScopedAutomatch = Omit<AutomatchResult, "dedupe"> & {
  /** The folding counts of the whole run. Only on an owner's unfiltered view: they describe every pair, not a scoped list. */
  dedupe?: AutomatchResult["dedupe"];
  /** Each assigned agent's pairs at 50 and above (Unassigned when it has any). Owners only; absent for everyone else. */
  agentCounts?: AgentAssignmentCount[];
};

/**
 * The pairs and stats one viewer gets from a matching run. The strong and fair counts are of the pairs shown; demand, listings
 * and asks stay the run's totals. An owner gets every pair (or the one agent's, with ?agent=) and the breakdown of all of them;
 * anyone else gets only the pairs on their own listings, whatever ?agent= says. Shared by every staff loader, so they can't drift.
 */
export function scopeAutomatch(result: AutomatchResult, o: { owner: boolean; agentId: number | null; agentFilter?: string | null }): ScopedAutomatch {
  const filter = parseOwnerAgentFilter(o.owner, o.agentFilter);
  const pairs = o.owner ? applyOwnerAgentFilter(result.pairs, filter) : scopeAutomatchPairs(result.pairs, { owner: false, agentId: o.agentId });
  const { dedupe, ...totals } = result;
  return {
    ...totals,
    pairs,
    ...recountBands(pairs),
    ...(o.owner && filter == null ? { dedupe } : {}),
    ...(o.owner ? { agentCounts: agentAssignmentCounts(result.pairs) } : {}),
  };
}

/** The staff loaders' options: the signed-in email (null when signed out) and the raw ?agent= (owners only; ignored otherwise). */
export type StaffOptions = AutomatchOpts & { email: string | null; agentFilter?: string | null };

/**
 * The matching itself, with no owner check (the CLI is run on the server by its operator). Reads the demand, the active
 * listings and the agents, then pairs them. Nothing is written except what the search store's sync always does.
 */
export async function loadAutomatch(o: AutomatchOpts = {}): Promise<AutomatchResult> {
  return (await automatchRun(o)).result;
}

/**
 * The matching, with the CRM's agents too (the leads need them to tell whose listing is whose). Read only.
 * `crm`: whether this run read the CRM completely. When it didn't, the alerts send nothing (automatch-alert.ts); `missing` names what wasn't read.
 */
export async function automatchRun(o: AutomatchOpts = {}): Promise<{ result: AutomatchResult; agents: SeamAgent[]; listings: Listing[]; demand: SearchRow[]; crm: CrmReadiness }> {
  const env = o.env ?? runtimeEnv();
  const root = o.root ?? periskopeRoot(env);
  const seam = o.seam ?? crmSeamFromEnv(env, o.fetcher);
  let agentsRejected = false;
  const [crm, agentsRead] = await Promise.all([
    seam.listings().catch((): CrmListingsState => ({ status: "not-connected", text: CRM_UNREACHABLE_TEXT })),
    seam.agents().catch((): SeamAgent[] => {
      agentsRejected = true;
      return [];
    }),
  ]);
  // The second numbers agents post from (REALTY_AGENT_ALT_PHONES), so a post from them is recognised as that agent's own.
  const agents = withAltPhones(agentsRead, parseAgentAltPhones(env.REALTY_AGENT_ALT_PHONES));
  // Read after listings() and agents(): the seam says whether those reads were complete (no readiness: complete).
  const ready = seam.readiness?.() ?? { complete: true, missing: [] };
  const missing = [...new Set([...(agentsRejected ? ["agents"] : []), ...ready.missing])];
  const readiness: CrmReadiness = { complete: ready.complete && !agentsRejected, missing };
  const { demand, taught, areaTaught } = withSearchStore(root, (store) => ({ demand: store.allRows("demand"), taught: store.knownTerms(), areaTaught: store.taughtAreas() }));
  const usable = demand.filter((d) => d.status !== "ignored" && d.status !== "parked");
  const byId = new Map<string, SearchRow>(usable.map((d) => [d.id, d]));
  const asks = usable.flatMap((d) => {
    const a = askOf(d);
    return a ? [a] : [];
  });
  const none = { strong: { before: 0, after: 0 }, fair: { before: 0, after: 0 } };
  if (crm.status !== "ok") return { result: { demand: usable.length, asks: asks.length, listings: 0, crmText: crm.text, strong: 0, fair: 0, dedupe: none, pairs: [] }, agents, listings: [], demand, crm: readiness };

  const active = crm.listings.filter((l) => l.status === "active" && !listingTitleUnavailable(l.title));
  const areas = o.areas ?? areasOf(root, env, o.fetcher, taught);
  const knowledge = withTaught(resolveAreaKnowledge(join(dirname(root), "area-knowledge.json")), areaTaught);
  // DESK_CONTROLLED_PLACES: the CRM's place list, with the Desk's taught names as extra aliases (null with the flag off).
  const places = crm.places ? crm.places.withTaughtAliases(aliasesOf(taught)) : null;
  const scoredAll = await automatchPairs(asks, active, areas, o.now ?? new Date(), knowledge, places);
  const postIdOf = (askId: string) => {
    const m = byId.get(askId)?.messageIds[0];
    return m ? requestIdOf(m) : null;
  };
  const store = new PeriskopeStore(root);
  // The agent's "client is flexible on size" confirms (size-flex.ts), read once. No size is held for flexibility any more, so applySizeGate ignores them.
  const confirmed = new Map(store.sizeFlexConfirms().map((r) => [r.requestId, { by: r.by, at: r.at }] as const));
  const flexConfirmed = (askId: string): FlexConfirm | undefined => {
    const requestId = postIdOf(askId);
    return requestId != null ? confirmed.get(requestId) : undefined;
  };
  // The square footage gate (size-gate.ts) comes before the feedback, the folding and the counts, so an excluded pair vanishes from all of them.
  const gated = o.sizeGate === false ? scoredAll : applySizeGate(scoredAll, { flexConfirmed });
  // A stored request on the review list (review-holds.ts: a post that mixes several clients) is held for review whatever the size gate said: shown, never emailed.
  const gatedAsks = new Set(gated.map((p) => p.ask.id));
  const reviewAsks = new Set(usable.filter((d) => gatedAsks.has(d.id) && heldForReview(postIdOf(d.id), o.reviewHeld)).map((d) => d.id));
  const scored = gated.map((p) => (reviewAsks.has(p.ask.id) ? { ...p, sizeHold: REVIEW_HOLD } : p));
  // The agents' feedback (flow/agent-feedback.ts) changes what's matched, before the folding and the bands.
  const statuses = store.matchStatuses();
  const learned = learnFromFeedback(scored, statuses, postIdOf);
  // The furnishing and kind penalties hold after feedback that rescored a pair from its parts.
  const further = reapplyPenalties(applyFurtherFeedback(learned, statuses, postIdOf));
  // A listing's holding agent asking for their own listing is not a buyer, and a listing's own advert is not a request for it: both left out before the folding and the bands.
  const others = further.filter((p) => !isListingHolderAsk(p.ask.sender || byId.get(p.ask.id)?.senderPhone || null, p.listing.agentId, agents) && !isOwnListingAdvert(p.ask, p.listing));
  // A marked copy (a status on this ask's request and listing) stands for its repost group.
  const marks = new Set(statuses.map((s) => `${s.requestId}|${s.listingKey}`));
  const hasMark = (askId: string, listing: Listing) => {
    const requestId = postIdOf(askId);
    return requestId != null && marks.has(`${requestId}|${ourListingKey(listing)}`);
  };
  const names = new Map<number, string>(agents.flatMap((a) => (a.name ? [[a.id, a.name] as const] : [])));
  // A row folds several asks: if any of them is held for review, the row is (the row's own best ask may not be the one that trips it).
  const groups = foldSameSenderPairs(others, hasMark).map((g) => (g.foldedAskIds.some((id) => reviewAsks.has(id)) ? { ...g, sizeHold: REVIEW_HOLD } : g));
  const dedupe = dedupeCounts(others, hasMark);
  const pairs = groups.filter((p) => p.score >= FAIR).map((p) => rowOf(p, byId, names, agents));
  return { result: { demand: usable.length, asks: asks.length, listings: active.length, crmText: null, strong: dedupe.strong.after, fair: dedupe.fair.after, dedupe, pairs }, agents, listings: crm.listings, demand, crm: readiness };
}

/** The area resolver, kept for ten minutes as the intake keeps its own (periskope-intake.ts oursAreas), so a page load doesn't look the same areas up again. */
let areaCache: { at: number; resolver: AreaResolver } | null = null;
const AREA_CACHE_MS = 10 * 60_000;

function areasOf(root: string, env: Env, fetcher: typeof fetch | undefined, taught: KnownTerm[]): AreaResolver {
  if (!areaCache || Date.now() - areaCache.at > AREA_CACHE_MS) {
    areaCache = { at: Date.now(), resolver: new CachedAreaResolver(areasFromEnv(new AreaStore(join(dirname(root), "areas")), env, fetcher, aliasesOf(taught))) };
  }
  return areaCache.resolver;
}

function rowOf(p: AutomatchGroup, byId: ReadonlyMap<string, SearchRow>, names: Map<number, string>, agents: readonly SeamAgent[] = []): AutomatchRow {
  const d = byId.get(p.ask.id);
  const holder = p.listing.agentId > 0 ? p.listing.agentId : null;
  const senderPhone = d?.senderPhone ?? p.ask.sender ?? "";
  const ourAgent = isOurAgentAsk({ sender: p.ask.sender, senderPhone, firm: d?.firm ?? null, senderName: d?.senderName ?? null }, agents);
  const foldedPostIds = p.foldedAskIds.flatMap((id) => {
    const messageId = byId.get(id)?.messageIds[0];
    return messageId ? [requestIdOf(messageId)] : [];
  });
  return {
    score: p.score,
    posts: p.posts,
    asked: p.foldedAskIds.length,
    foldedPostIds,
    band: bandOf(p.score) ?? "fair",
    reason: p.reason,
    ourAgent,
    ...(p.areaRelation === "same" || p.areaRelation === "nearby" ? { areaRelation: p.areaRelation } : {}),
    ask: {
      ...p.ask,
      senderName: d?.senderName ?? null,
      firm: d?.firm ?? null,
      senderPhone,
      postId: d?.messageIds[0] ? requestIdOf(d.messageIds[0]) : null,
      originalText: d?.originalText ?? null,
    },
    listing: {
      id: p.listing.id,
      title: p.listing.title || "Listing",
      url: /^https?:\/\//i.test(p.listing.url) ? p.listing.url : null,
      area: p.listing.area || null,
      ...(p.listing.areaGuess ? { areaGuess: true as const } : {}),
      price: p.listing.price || null,
      currency: p.listing.currency,
      ttdEquiv: p.listing.ttdEquiv ?? null,
      beds: p.listing.beds || null,
      type: listingTypeWord(p.listing.title, p.listing.propertyKind),
      address: p.listing.address || null,
      furnishing: p.listing.furnishing ?? null,
      agentName: holder == null ? null : (names.get(holder) ?? `agent #${holder}`),
      agentId: holder,
      fingerprint: listingFingerprint(p.listing),
      ...(p.listing.sizeIsFrom ? { sizeIsFrom: true as const } : {}),
    },
    listingKey: ourListingKey(p.listing),
    ...(p.sizeHold ? { sizeHold: p.sizeHold } : {}),
    ...(p.sizeFlex ? { sizeFlex: p.sizeFlex } : {}),
    ...(p.sizeUnknown ? { sizeUnknown: p.sizeUnknown } : {}),
  };
}

/**
 * The 1on1 CRM Automatch (app/realty/automatch), read only. A signed-in staff member gets the pairs they may see (scopeAutomatch):
 * an owner every pair, anyone else only the listings they hold. With owner false the page doesn't show the breakdown. With no
 * signed-in email (the login gate on, signed out) nothing is read, not the store, not the CRM, and the caller gets { owner: false }.
 */
export async function staffAutomatch(o: StaffOptions): Promise<{ owner: false } | ({ owner: boolean } & ScopedAutomatch)> {
  const env = o.env ?? runtimeEnv();
  if (!o.email && !ownerAllowed(null, env)) return { owner: false };
  const owner = deskAdminAllowed(o.email, env);
  const { result, agents } = await automatchRun({ ...o, env });
  return { owner, ...scopeAutomatch(result, { owner, agentId: agentIdOf(o.email, agents), agentFilter: o.agentFilter }) };
}
