import { deskAdminAllowed, emailAllowed, gateConfig, ownerAllowed, parseAllowlist } from "../../lib/gate.ts";
import { CRM_UNREACHABLE_TEXT, toMatchListing, type CrmListingsState, type CrmSeam } from "../flow/crm-seam.ts";
import { digestOf, liveDesk, type Digest, type LiveDesk } from "../flow/live-match.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { MarketClient, marketConfigFromEnv } from "../flow/market-search.ts";
import { recommendationsFor, type DeskListing, type Recommendations } from "../flow/recommendations.ts";
import { crmSeamFromEnv } from "./crm-shared.ts";
import { PeriskopeStore } from "./periskope-store.ts";
import { OPEN_REQUESTS, REQUEST_LIMIT, searchRequests, type RequestCriteria, type RequestsResult } from "../flow/requests.ts";
import { periskopeRoot } from "./periskope-root.ts";

/**
 * The staff buyer-request feed and the desk's recommendations, with this server's settings: the market config from
 * marketConfigFromEnv (as staffMarketSearch does) and BOPS_OWNER_EMAILS for the owner list. Read only; it writes nothing.
 * Never throws: a failure comes back as an error status for the page to show.
 */

type Opts = { env?: Env; fetcher?: typeof fetch };

/** Where the Periskope intake keeps its files (realty/node/periskope-intake.ts uses the same default). */
export const defaultIntakeRoot = () => periskopeRoot();

/** The desk: the market-side recommendations, the live WhatsApp side, and what the CRM seam said about our listings. */
/** `crmText` is the honest "CRM not connected / unreachable" line, or null when our listings were read. */
export type DeskView = Recommendations & { live: LiveDesk; crm: CrmListingsState["status"]; crmText: string | null };

/** How many open requests the desk reads (it only matches the newest three). */
const DESK_REQUESTS = 10;

function clientFrom(o: Opts): MarketClient | null {
  const cfg = marketConfigFromEnv(o.env ?? runtimeEnv());
  return cfg ? new MarketClient(cfg, o.fetcher) : null;
}

/** The market's buyer requests. Owners only (ownerAllowed): anyone else gets { status: "owners-only" } and the market isn't called. */
export async function staffRequests(c: RequestCriteria, o: Opts & { limit?: number; email?: string | null } = {}): Promise<RequestsResult> {
  if (!deskAdminAllowed(o.email, o.env ?? runtimeEnv())) return { status: "owners-only" };
  try {
    return await searchRequests(c, clientFrom(o), o.limit ?? REQUEST_LIMIT);
  } catch {
    return { status: "error", reason: "unavailable" };
  }
}

/**
 * The desk's recommendations for the signed-in email (null when there's no session). Owners get the market side (other
 * agencies' requests); everyone gets their own WhatsApp requests' live matches once the CRM seam knows their number.
 * Our listings come from the CRM seam (not connected yet). `intakeRoot` and `seam` are for tests.
 */
export async function staffRecommendations(o: Opts & { email: string | null; listings?: DeskListing[] | null; intakeRoot?: string; seam?: CrmSeam; showHidden?: boolean }): Promise<DeskView> {
  const env = o.env ?? runtimeEnv();
  const seam = o.seam ?? crmSeamFromEnv(env);
  const [crm, agents] = await Promise.all([
    seam.listings().catch((): CrmListingsState => ({ status: "not-connected", text: CRM_UNREACHABLE_TEXT })),
    seam.agents().catch(() => []),
  ]);
  const email = o.email?.trim().toLowerCase() ?? null;
  const agentId = email ? (agents.find((a) => a.email === email)?.id ?? null) : null;
  const owners = parseAllowlist(env.BOPS_OWNER_EMAILS ?? "");
  const caller = clientFrom({ env, fetcher: o.fetcher });
  // Desk admins get the market side. With the login gate off there's no session, so this falls back to the owner and
  // teacher lists themselves (a missing list is nobody), matching the previous BOPS_OWNER_EMAILS-only check.
  const cfg = gateConfig(env);
  const owner = !cfg
    ? !!o.email && (emailAllowed(o.email, owners) || emailAllowed(o.email, parseAllowlist(env.BOPS_TEACH_EMAILS ?? "").filter((a) => !a.startsWith("@"))))
    : deskAdminAllowed(o.email, env);
  const recOwners = owner && o.email ? [...new Set([...owners, o.email.trim().toLowerCase()])] : owners;
  const requests: RequestsResult = owner
    ? await searchRequests(OPEN_REQUESTS, caller, DESK_REQUESTS).catch((): RequestsResult => ({ status: "error", reason: "unavailable" }))
    : { status: "ok", rows: [] };
  const recs = await recommendationsFor({
    email: o.email,
    owners: recOwners,
    listings: o.listings ?? (crm.status === "ok" ? crm.listings.filter((l) => l.status === "active").map(toMatchListing) : null),
    agentId,
    requests,
    caller,
  });
  const store = new PeriskopeStore(o.intakeRoot ?? defaultIntakeRoot());
  const live = liveDesk({ email: o.email, owner: recs.owner, agents, rows: store.liveShown(), statuses: store.matchStatuses(), showHidden: o.showHidden });
  return { ...recs, live, crm: crm.status, crmText: crm.status === "ok" ? null : crm.text };
}

/**
 * The daily digest (app/realty/digest), read only. A signed-in staff member gets the same dataset an owner gets, with owner false so
 * the page hides the owners' buttons (the replay). With no signed-in email (the login gate on, signed out) nothing is read, and the
 * caller gets { owner: false } only.
 */
export async function staffDigest(o: { email: string | null; env?: Env; intakeRoot?: string; now?: Date; seam?: CrmSeam }): Promise<{ owner: false } | { owner: boolean; digest: Digest; crmText: string | null }> {
  const env = o.env ?? runtimeEnv();
  if (!o.email && !ownerAllowed(null, env)) return { owner: false };
  const store = new PeriskopeStore(o.intakeRoot ?? defaultIntakeRoot());
  const crm = await (o.seam ?? crmSeamFromEnv(env)).listings();
  return { owner: deskAdminAllowed(o.email, env), digest: digestOf(store.liveShown(), o.now ?? new Date(), 24, store.matchStatuses()), crmText: crm.status === "ok" ? null : crm.text };
}
