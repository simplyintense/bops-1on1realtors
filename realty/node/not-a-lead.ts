import { deskAdminAllowed } from "../../lib/gate.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { bandOf } from "../flow/automatch.ts";
import { liveDesk } from "../flow/live-match.ts";
import { parseNotALeadPost, requestLineOf } from "../flow/reason-review.ts";
import type { CrmSeam } from "../flow/crm-seam.ts";
import { exclusive, staffAccess, staffEmail, type Reply } from "./periskope-intake.ts";
import { crmSeamFromEnv } from "./crm-shared.ts";
import { automatchRun, type AutomatchOpts } from "./automatch.ts";
import { addPendingReasonReview } from "./reason-review.ts";
import { defaultIntakeRoot } from "./requests.ts";
import { PeriskopeStore, requestIdOf } from "./periskope-store.ts";
import { syncFromJsonl } from "./search-store.ts";

/**
 * The "Not a lead" route's logic (app/api/realty/not-a-lead): a staff member marks a WhatsApp request (or an Automatch lead's ask)
 * as not a lead, so it leaves matching, search and the desk. It is a kind override with status "ignored" (realty/node/periskope-store.ts
 * setKindOverride), the same one a CLI correction writes. Then the observation is rebuilt and the search store synced, so the
 * change shows at once. Bops's own store only: nothing is sent, and the CRM is not written.
 *
 * An owner may mark any request in the store. An agent may mark a request only if the desk already shows it to them: a live
 * request on their own desk or on a listing they hold, or an Automatch lead on a listing they hold. Otherwise 403. A request that
 * isn't in the store is 404. Marking an ignored request again changes nothing. `clear: true` takes the flag off again.
 * Setting the flag requires a reason (realty/flow/reason-review.ts parseNotALeadPost). The chosen reason replaces the old fixed
 * line. Rows already stored with reason "Not a lead" still read. A new mark also leaves a pending Teach review. Matching does
 * not read that review file; it still hides the request because the override status is "ignored".
 *   POST { requestId, reason, note? } → 200 { requestId, notALead: true, changed }
 *   POST { requestId, clear: true }   → 200 { requestId, notALead: false, changed }
 *                                    400 bad body · 403 not yours · 404 not on the desk · 401/403/503 from staffAccess
 */

/** Older Not a lead rows stored this fixed line. New rows store a FEEDBACK_REASONS id instead. Both still read. */
export const LEGACY_NOT_A_LEAD_REASON = "Not a lead";

export type NotALeadOptions = Omit<AutomatchOpts, "now"> & { env?: Env; root?: string; now?: () => Date; seam?: CrmSeam };

export async function setNotALead(request: Request, o: NotALeadOptions = {}): Promise<Reply> {
  const env = o.env ?? runtimeEnv();
  const denied = await staffAccess(request, env);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { status: 400, body: { error: "send JSON with requestId" } };
  }
  const parsed = parseNotALeadPost(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const { post } = parsed;
  const by = await staffEmail(request, env);
  const at = (o.now?.() ?? new Date()).toISOString();
  const root = o.root ?? defaultIntakeRoot();
  const store = new PeriskopeStore(root);
  const messageId = messageIdOf(store, post.requestId);
  if (!messageId) return { status: 404, body: { error: "That request isn't on the desk." } };
  if (!deskAdminAllowed(by, env) && !(await agentSees(post.requestId, by, { ...o, env, root }))) {
    return { status: 403, body: { error: "That request isn't yours." } };
  }
  return exclusive((): Reply => {
    const ignored = store.kindOverrides().some((r) => r.messageId === messageId && r.status === "ignored");
    const unchanged = post.clear ? !ignored : ignored;
    if (unchanged) return { status: 200, body: { requestId: post.requestId, notALead: !post.clear, changed: false } };
    // A clear keeps the other override fields (side, place, type); setKindOverride merges them.
    if (post.clear) {
      store.setKindOverride({ messageId, status: null, by, at });
    } else {
      store.setKindOverride({ messageId, status: "ignored", by, reason: post.reason, note: post.note, at });
      const live = store.live().find((r) => r.requestId === post.requestId);
      const stored = live ? undefined : store.posts().find((p) => requestIdOf(p.messageId) === post.requestId);
      addPendingReasonReview(root, {
        kind: "not-a-lead",
        requestId: post.requestId,
        reason: post.reason,
        note: post.note,
        by,
        at,
        context: {
          listingTitle: null,
          listingKey: null,
          askArea: live?.request.area ?? stored?.area ?? null,
          listingArea: null,
          requestLine: requestLineOf(
            live
              ? { area: live.request.area, beds: live.request.beds, type: live.request.propertyType, intent: live.request.intent }
              : { area: stored?.area ?? null, beds: stored?.beds ?? null, type: stored?.type ?? null, intent: stored?.intent ?? null },
          ),
        },
      });
    }
    store.reprojectObservation(store.posts());
    syncFromJsonl(root, { force: true });
    return { status: 200, body: { requestId: post.requestId, notALead: !post.clear, changed: true } };
  });
}

/** The stored message behind a request id: a live request, else a stored post (both hash their messageId the same way). */
function messageIdOf(store: PeriskopeStore, requestId: string): string | null {
  return store.live().find((r) => r.requestId === requestId)?.messageId ?? store.posts().find((p) => requestIdOf(p.messageId) === requestId)?.messageId ?? null;
}

/** An agent sees a request if it's on their live desk (their own, or on a listing they hold), or an Automatch lead on a listing they hold. */
async function agentSees(requestId: string, email: string | null, o: NotALeadOptions & { env: Env; root: string }): Promise<boolean> {
  if (!email) return false;
  const seam = o.seam ?? crmSeamFromEnv(o.env);
  const agents = await seam.agents().catch(() => []);
  const desk = liveDesk({ email, owner: false, agents, rows: new PeriskopeStore(o.root).live(), showHidden: true });
  const cards = [...(desk.yours.status === "ok" ? desk.yours.cards : []), ...desk.onListings];
  if (cards.some((c) => c.requestId === requestId)) return true;
  const { result, agents: crmAgents } = await automatchRun({ ...o, seam, now: o.now?.() });
  const id = crmAgents.find((a) => a.email?.trim().toLowerCase() === email.trim().toLowerCase())?.id;
  return id != null && result.pairs.some((p) => bandOf(p.score) === "strong" && p.ask.postId === requestId && p.listing.agentId === id);
}
