import { askOf } from "../flow/automatch.ts";
import type { PreviouslyAsk } from "../flow/previously-emailed.ts";
import { requestIdOf } from "./periskope-store.ts";
import { holdingAsksOf } from "./holding-agent-alerts.ts";
import type { SearchRow } from "./search-store.ts";

/**
 * The stored requests as "Previously emailed" reads them, by post id: the ask in display words (no number, no message body),
 * the record's status, and the ask the matcher reads (null when it can't be matched). Parked and ignored records are kept, because
 * an alert already went out for them. Every message id of a record maps to the same entry.
 */
export function previouslyAsksOf(rows: readonly SearchRow[]): Map<string, PreviouslyAsk> {
  const out = new Map<string, PreviouslyAsk>();
  for (const d of rows) {
    const leads = holdingAsksOf([d]);
    const matchable = askOf(d);
    for (const id of new Set(d.messageIds.map((m) => requestIdOf(m)).filter(Boolean))) {
      const lead = leads.find((a) => a.postId === id);
      if (lead && !out.has(id)) out.set(id, { lead, status: d.status ?? null, matchable });
    }
  }
  return out;
}
