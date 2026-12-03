import { setSizeFlex } from "@/realty/node/size-flex.ts";

export const dynamic = "force-dynamic";

/**
 * Staff confirms that a client is flexible on size for a held Automatch match, or takes that back (realty/node/size-flex.ts). An
 * owner may do it for any row on the page; an agent only for a listing they hold. Behind the login gate (401 signed out). Nothing is
 * sent and the CRM is not written.
 *   POST { requestId, listingKey } → 200 { requestId, listingKey, flexible, changed }
 *   POST { requestId, listingKey, clear: true } → 200 { …, flexible: false, changed }
 */
export async function POST(request: Request) {
  const r = await setSizeFlex(request);
  return Response.json(r.body, { status: r.status });
}
