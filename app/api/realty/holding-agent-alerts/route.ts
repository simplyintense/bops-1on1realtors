import { loadHoldingAgentAlerts } from "@/realty/node/holding-agent-alerts.ts";

export const dynamic = "force-dynamic";

/**
 * Server to server, for the 1on1 CRM only: Authorization: Bearer <BOPS_AUTOMATCH_TOKEN>. Read-only Auto-Match alerts that
 * actually went out, for listings the ?email= CRM agent currently holds. Never the owner-all view. No phone number.
 * Not behind the Google gate (lib/gate.ts). Does not send, write, or record Contacted.
 *   GET ?email= → 200 { ok, alerts } · 400 { error } · 401 { error } · 503 { error }
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const { status, body } = await loadHoldingAgentAlerts({
    authorization: request.headers.get("authorization"),
    email: url.searchParams.get("email"),
  });
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
