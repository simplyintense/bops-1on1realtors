import { setMatchFollowUp } from "@/realty/node/match-status.ts";

export const dynamic = "force-dynamic";

/**
 * Staff marks one listing match on a WhatsApp request: contacted, viewing-booked, not-a-fit, already-in-touch or closed, or null to
 * clear. A live match is open to any signed-in staff, as before; an Automatch lead is only for its owner or the agent holding the
 * listing (403 otherwise). Bops's own record only; nothing is sent and the CRM isn't touched (realty/node/match-status.ts).
 * Behind the login gate (401 signed out); 403 on the public demo; 503 if the gate is on but not set up.
 *   POST { requestId, listingKey, status, reason?, note? } → 200 { requestId, listingKey, status, changed }
 * Not a fit is refused without a reason.
 */
export async function POST(request: Request) {
  const r = await setMatchFollowUp(request);
  return Response.json(r.body, { status: r.status });
}
