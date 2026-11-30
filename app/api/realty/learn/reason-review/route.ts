import { decideReasonReview } from "@/realty/node/reason-review.ts";

export const dynamic = "force-dynamic";

/**
 * An owner approves or dismisses one pending desk reason (Not a fit or Not a lead). Owners only (ownerAccess). Approving
 * keeps the row as approved knowledge in reason-reviews.jsonl. Matching does not read that file. CSRF is the proxy's
 * same-site write check, the same one as the other desk writes: this path is not open.
 *   POST { id, action: "approve" | "dismiss" } → 200 { id, status, changed }
 */
export async function POST(request: Request) {
  const r = await decideReasonReview(request);
  return Response.json(r.body, { status: r.status });
}
