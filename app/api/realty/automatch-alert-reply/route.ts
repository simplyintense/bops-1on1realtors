import { alertReplyEnabled } from "@/realty/flow/automatch-alert-reply.ts";
import { runtimeEnv } from "@/realty/flow/env.ts";
import { inboundMailOf, recordAlertReply, webhookAuthorized } from "@/realty/node/automatch-alert-reply.ts";

export const dynamic = "force-dynamic";

/**
 * Inbound Auto-Match alert replies (Resend receiving on the reply subdomain only). Off unless
 * AUTOMATCH_ALERT_REPLY_ENABLED=1. Never enable receiving on the 1on1realtors.com root domain.
 * POST a signed webhook; records the outcome; does not send mail.
 */
export async function POST(request: Request) {
  const env = runtimeEnv();
  if (!alertReplyEnabled(env)) return Response.json({ error: "Alert replies are not enabled." }, { status: 404 });
  if (!webhookAuthorized(request, env)) return Response.json({ error: "Unauthorized." }, { status: 401 });
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Send JSON." }, { status: 400 });
  }
  const result = recordAlertReply(inboundMailOf(body), { env });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return Response.json({ ok: true, recorded: result.recorded, requestId: result.change.requestId, status: result.change.status });
}
