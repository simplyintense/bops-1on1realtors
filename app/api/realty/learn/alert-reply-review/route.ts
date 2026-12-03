import { decideAlertReplyReview } from "@/realty/node/alert-reply-review.ts";

export const dynamic = "force-dynamic";

/**
 * An owner approves or dismisses one pending agent reply to an Auto-Match alert. Owners only. Approving marks the review row
 * approved in alert-reply-reviews.jsonl; it does not change any match status or scoring. CSRF is the proxy's same-site write
 * check, the same one as the other desk writes: this path is not open.
 *   POST { id, action: "approve" | "dismiss" } → 200 { id, status, changed }
 */
export async function POST(request: Request) {
  const r = await decideAlertReplyReview(request);
  return Response.json(r.body, { status: r.status });
}
