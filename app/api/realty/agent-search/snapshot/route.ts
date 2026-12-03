import { agentSnapshot, bearerOk } from "@/realty/node/agent-search.ts";
import { placeIndexFor } from "@/realty/node/search-places.ts";
import { periskopeRoot } from "@/realty/node/periskope-root.ts";

export const dynamic = "force-dynamic";

/**
 * Server to server, for the 1on1 Realtors staff MCP only: Authorization: Bearer <BOPS_MCP_TOKEN>. Market counts and prices by
 * area, type, listing type and currency. No phone, text or group (realty/node/agent-search.ts). An area that names a CRM place
 * counts the places inside it; the place list is read only after the token is checked.
 *   GET → 200 { kind, groups, place? } · 400 { error } · 401 { error }
 */
export async function GET(request: Request) {
  const root = periskopeRoot();
  const authorization = request.headers.get("authorization");
  const places = bearerOk(authorization, process.env) ? await placeIndexFor(process.env) : null;
  const { status, body } = agentSnapshot({ authorization, params: new URL(request.url).searchParams }, root, process.env, places);
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
