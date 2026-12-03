import Link from "next/link";
import type { PreviouslyEmailedRow } from "@/realty/flow/previously-emailed.ts";
import { dateAst } from "@/realty/node/group-posts.ts";

/**
 * Previously emailed (realty/flow/previously-emailed.ts): the Auto-Match alerts that went out and whose match is no longer an
 * active strong match, each with why. A reference only: nothing is sent from here, and a dropped match is not emailed again.
 */
export function PreviouslyEmailed({ rows, owner, total }: { rows: readonly PreviouslyEmailedRow[]; owner: boolean; total: number }) {
  if (!total) {
    return <p className="rt-muted text-sm">Nothing yet. When a match you were emailed about is no longer active, it stays here with the reason.</p>;
  }
  return (
    <ol className="grid gap-3">
      {rows.map((r) => (
        <li key={`${r.requestId}-${r.listingKey}`} className="rt-card grid gap-1 p-4">
          <p className="font-medium">{r.listingTitle}</p>
          {r.ask ? <p className="rt-muted text-sm">{r.ask}</p> : null}
          <p className="text-sm">{r.reason}</p>
          <p className="rt-muted text-xs">
            Emailed {dateAst(r.sentAt)}
            {owner ? ` · ${r.agentName ?? "Unassigned → office"}` : ""}
            {r.outcomeLabel ? ` · ${r.outcomeLabel}` : ""}
            {r.cardId ? (
              <>
                {" · "}
                <Link href={`/realty/automatch#${r.cardId}`} className="rt-link">
                  Open the card
                </Link>
              </>
            ) : null}
          </p>
        </li>
      ))}
    </ol>
  );
}
