import { deskAdminAllowed } from "../../lib/gate.ts";
import { runtimeEnv, type Env } from "../flow/env.ts";
import { bandOf } from "../flow/automatch.ts";
import { agentIdOf } from "../flow/automatch-scope.ts";
import type { CrmSeam } from "../flow/crm-seam.ts";
import { exclusive, staffAccess, staffEmail, type Reply } from "./periskope-intake.ts";
import { automatchRun, type AutomatchOpts } from "./automatch.ts";
import { defaultIntakeRoot } from "./requests.ts";
import { PeriskopeStore } from "./periskope-store.ts";

/**
 * The "Client is flexible on size" route's logic (app/api/realty/size-flex). A flex hold (a listing a little under the ask, see
 * realty/flow/size-gate.ts) waits until the agent has checked with the client. This records that check for the ask: every flex hold
 * of the same request is released to normal review and send, with who confirmed and when. Clearing takes it off again and the hold
 * comes back. Bops's own store only: nothing is sent, and the CRM is not written.
 *
 * This confirm is for WhatsApp asks, which have no CRM client. A CRM client's own size confirm (size_flexible with size_flexible_confirmed_at,
 * read by the vendor matching in automatch-vendor.ts) releases that client's pairs there, so the vendor side never waits on this one.
 *
 * The row must be on the Automatch page now (a fair or strong pair, found the way the page finds it). An owner, or the agent who
 * holds that listing, may set it; anyone else gets 403. Only a flex hold can be confirmed: a kind-of-space hold, or a row with no hold, is 409.
 * A confirm on a row that already shows one is 200 and changes nothing, so a double click is harmless.
 *   POST { requestId, listingKey }        → 200 { requestId, listingKey, flexible: true, changed }
 *   POST { requestId, listingKey, clear } → 200 { requestId, listingKey, flexible: false, changed }
 *                 400 bad body · 403 not yours · 404 not on the page · 409 not waiting on a size confirm (or not confirmed, to clear)
 *                 401/403/503 from staffAccess
 */

export type SizeFlexOptions = Omit<AutomatchOpts, "now"> & { env?: Env; root?: string; now?: () => Date; seam?: CrmSeam };

export type SizeFlexPost = { requestId: string; listingKey: string; clear: boolean };

/** The POST body: a request id (requestIdOf, 24 hex characters), the row's listing key, and clear only when it is true. */
export function parseSizeFlexPost(body: unknown): { ok: true; post: SizeFlexPost } | { ok: false; error: string } {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  if (!b) return { ok: false, error: "send JSON with requestId and listingKey" };
  const { requestId, listingKey, clear } = b;
  if (typeof requestId !== "string" || !/^[0-9a-f]{24}$/.test(requestId)) return { ok: false, error: "requestId isn't valid" };
  if (typeof listingKey !== "string" || !listingKey || listingKey.length > 2000) return { ok: false, error: "listingKey isn't valid" };
  if (clear !== undefined && clear !== true) return { ok: false, error: "clear is true or left out" };
  return { ok: true, post: { requestId, listingKey, clear: clear === true } };
}

export async function setSizeFlex(request: Request, o: SizeFlexOptions = {}): Promise<Reply> {
  const env = o.env ?? runtimeEnv();
  const denied = await staffAccess(request, env);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { status: 400, body: { error: "send JSON with requestId and listingKey" } };
  }
  const parsed = parseSizeFlexPost(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const { post } = parsed;
  const by = (await staffEmail(request, env)) ?? "Signed in";
  const at = (o.now?.() ?? new Date()).toISOString();
  const root = o.root ?? defaultIntakeRoot();
  const { result, agents } = await automatchRun({ ...o, env, root, now: o.now?.() });
  // A request folded into another row (a repost) still finds its row: its own post id is in the row's foldedPostIds.
  const row = result.pairs.find((p) => bandOf(p.score) !== null && (p.ask.postId === post.requestId || p.foldedPostIds.includes(post.requestId)) && p.listingKey === post.listingKey);
  if (!row) return { status: 404, body: { error: "That match isn't on the Automatch page." } };
  const owner = deskAdminAllowed(by, env);
  const mine = row.listing.agentId != null && row.listing.agentId === agentIdOf(by, agents);
  if (!owner && !mine) return { status: 403, body: { error: "That listing isn't yours." } };
  const reply = (flexible: boolean, changed: boolean): Reply => ({ status: 200, body: { requestId: post.requestId, listingKey: post.listingKey, flexible, changed } });
  if (post.clear) {
    if (!row.sizeFlex) return { status: 409, body: { error: "That match isn't confirmed flexible on size." } };
  } else {
    if (row.sizeFlex) return reply(true, false);
    if (row.sizeHold?.kind !== "flex") return { status: 409, body: { error: "That match isn't waiting on a size confirm." } };
  }
  // The confirm is per ask: every post the row stands for is released (or cleared) together.
  return exclusive((): Reply => {
    const store = new PeriskopeStore(root);
    const { changed } = post.clear ? store.clearSizeFlex(row.foldedPostIds) : store.confirmSizeFlex(row.foldedPostIds, by, at);
    return reply(!post.clear, changed);
  });
}
