import { handleAlertReplyWebhook } from "@/realty/node/automatch-alert-reply.ts";

export const dynamic = "force-dynamic";

/**
 * Inbound Auto-Match alert replies (Resend receiving on the reply subdomain only). Off unless
 * AUTOMATCH_ALERT_REPLY_ENABLED=1. Never enable receiving on the 1on1realtors.com root domain.
 * Resend's webhook is metadata only: the body is fetched from the Received emails API, and the reply is filed as a pending
 * review for Teach. It never sets a match status. 503 when the body cannot be read yet, so Resend retries.
 */
export async function POST(request: Request) {
  const r = await handleAlertReplyWebhook(request);
  return Response.json(r.body, { status: r.status });
}
