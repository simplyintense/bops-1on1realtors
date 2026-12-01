import { answerInputOf, answerQuestion } from "@/realty/node/learn-actions.ts";
import { staffEmail, teacherAccess } from "@/realty/node/periskope-intake.ts";
import { periskopeRoot } from "@/realty/node/periskope-root.ts";
import { NotInQueueError, SearchInputError } from "@/realty/node/search-store.ts";

export const dynamic = "force-dynamic";

/**
 * Teachers only (BOPS_TEACH_EMAILS; anyone else gets a 404). One Teach question answered yes or no: a question on a queued post, or a
 * place name (a guess, or an unknown place). The server recomputes the question for the post, so the client never sends a snippet.
 *   POST { target: "queue", id, question: "place"|"budget"|"shortlet"|"type"|"sale_rent"|"not_listing", answer: "yes"|"no", details? }
 *   POST { target: "place", name, answer: "yes"|"no", details? }
 *     details: { area?, development?, type?, price?, currency? } (all optional; a yes on a place with no guess needs an area)
 *     → 200 { target, question, answer, stillQueued, saved }
 *     → 400 { error } bad input, or a yes with no area · 404 { error } not a teacher, or not in the queue
 */
export async function POST(request: Request) {
  const denied = await teacherAccess(request);
  if (denied) return Response.json(denied.body, { status: denied.status });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Send a JSON object." }, { status: 400 });
  }
  try {
    const input = answerInputOf(body);
    const by = (await staffEmail(request)) ?? "teacher";
    return Response.json(await answerQuestion(periskopeRoot(), input, by));
  } catch (e) {
    if (e instanceof SearchInputError) return Response.json({ error: e.message }, { status: 400 });
    if (e instanceof NotInQueueError) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
}
