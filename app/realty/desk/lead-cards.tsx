import { leadCardId, type LeadCardView, type LeadGroupView, type LeadsView } from "@/realty/flow/automatch-leads.ts";
import { phoneLabel, telHref } from "@/realty/flow/listing-contact.ts";
import { REASON_LABEL } from "@/realty/flow/match-status.ts";
import { dateAst } from "@/realty/node/group-posts.ts";
import { Notice } from "../notice";
import { FollowUpButtons } from "./follow-up-buttons";
import { OpenWhatsApp } from "./open-whatsapp";
import { NotALeadButton } from "./not-a-lead-button";
import { leadLabel } from "./copy";
import { ScoreBadge } from "../automatch/score-badge";
import { SizeFlexControl } from "../automatch/flex-button";
import { holdLabel, SIZE_IS_FROM_NOTE } from "@/realty/flow/size-gate.ts";

/**
 * Automatch lead cards (realty/flow/automatch-leads.ts): one per strong match (75 and above) that this person may see. Shared by
 * the desk (an agent's own listings, or every card for an owner) and /realty/automatch. Cards are grouped by ask and listing agent:
 * one card (<li>) per group, with the ask, who asked (name, firm and number as the store has them), and a count of the listings it
 * fits. Then one block per listing: why it fits, the 1on1 listing, a suggested opening message from Miles (the full text for the best
 * listing, the others behind "Suggested message"), an "Open in WhatsApp" link (a plain wa.me anchor, opened in the agent's own
 * browser; nothing is sent from here), and the outcome buttons. When the pair has no outcome yet, opening WhatsApp then asks the
 * agent to confirm they sent it or mark Not a fit; the open itself does not record Contacted. Not a fit asks for a reason before it
 * saves. Outcome buttons are saved to Bops's own record only. Once an outcome is set, an optional reason and note can still be added.
 * A listing with no outcome two hours after its match is labelled Stale. "Needs attention" keeps only cards whose Auto-Match alert
 * went out and that still have no outcome.
 *
 * Each listing block has its own id (leadCardId), so a link to /realty/desk#<id> (the admin digest's feedback links) opens the page at
 * that listing: the browser scrolls to it natively, and scroll-margin keeps it clear of the top bar.
 */

export function LeadCards({
  view,
  owner,
  showHidden,
  toggleHref,
  attention,
  attentionHref,
  error,
}: {
  view: LeadsView | null;
  owner: boolean;
  showHidden: boolean;
  toggleHref: string;
  attention: boolean;
  attentionHref: string;
  error?: string;
}) {
  if (!view) return <Notice tone="error">{error ?? "Lead cards couldn't load right now. The rest of the page still works."}</Notice>;
  return (
    <div className="grid gap-3">
      <p className="rt-muted text-sm">
        {showHidden ? "Showing cards marked not a fit or closed. " : view.hidden ? `${view.hidden} marked not a fit or closed are hidden. ` : ""}
        <a href={toggleHref} className="rt-link">
          {showHidden ? "Hide them" : "Show hidden"}
        </a>
        {" · "}
        <a href={attentionHref} className="rt-link" aria-pressed={attention}>
          {attention ? "Show all leads" : view.attention ? `Needs attention (${view.attention})` : "Needs attention"}
        </a>
      </p>
      {view.groups.length ? (
        <ol className="grid gap-4">
          {view.groups.map((g) => (
            <LeadGroup key={g.key} group={g} owner={owner} />
          ))}
        </ol>
      ) : (
        <Notice>{attention ? "No alerted matches waiting for a mark." : "No lead cards right now."}</Notice>
      )}
    </div>
  );
}

function LeadGroup({ group, owner }: { group: LeadGroupView; owner: boolean }) {
  // The header reads the group's best card (its ask, sender and asked count); each listing below has its own block.
  const [c] = group.cards;
  if (!c) return null;
  const n = group.cards.length;
  const tel = telHref(c.sender.phone);
  const telText = phoneLabel(c.sender.phone);
  return (
    <li className="rt-card grid gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rt-eyebrow">{leadLabel(owner, c.score)}</span>
        {c.asked > 1 ? <span className="rt-chip">Asked {c.asked} times</span> : null}
        {n > 1 ? <span className="rt-muted text-xs">{owner ? `Fits ${n} listings` : `Fits ${n} of your listings`}</span> : null}
      </div>

      <p className="font-medium">{c.ask}</p>
      {c.askFurnishing ? <p className="rt-muted text-sm">{c.askFurnishing}</p> : null}

      <p className="rt-muted text-sm">
        From {c.sender.name ?? "unnamed"}
        {c.sender.firm ? ` · ${c.sender.firm}` : ""}
        {c.sender.phone ? ` · ${c.sender.phone}` : ""}
      </p>
      {tel && telText ? (
        <p className="text-sm">
          <a href={tel} className="rt-link">
            Call {telText}
          </a>
        </p>
      ) : null}

      {group.cards.map((card, i) => (
        <LeadListing key={leadCardId(card.requestId, card.listingKey)} c={card} first={i === 0} />
      ))}

      <NotALeadButton requestId={c.requestId} />
    </li>
  );
}

/** One listing in a group: its own anchor, score, outcome and suggested message. The message is in full for the best listing only. */
function LeadListing({ c, first }: { c: LeadCardView; first: boolean }) {
  return (
    <section id={leadCardId(c.requestId, c.listingKey)} className="grid scroll-mt-24 gap-3 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <ScoreBadge score={c.score} />
        {c.stale ? <span className="rt-chip" aria-label="No outcome two hours after the match">Stale</span> : null}
        {c.listing.sizeIsFrom ? <span className="rt-chip">{SIZE_IS_FROM_NOTE}</span> : null}
        {c.hold ? <span className="rt-chip">{holdLabel(c.hold)}</span> : null}
        <span className="rt-muted text-xs">Matched {dateAst(c.matchedAt)}</span>
      </div>

      <div>
        <p className="text-sm">
          <span className="rt-muted">Our listing: </span>
          {c.listing.url ? (
            <a href={c.listing.url} className="rt-link" target="_blank" rel="noopener noreferrer">
              {c.listing.title}
            </a>
          ) : (
            c.listing.title
          )}
          {c.listing.price ? ` · ${c.listing.price}` : ""}
          {c.listingFurnishing ? ` · ${c.listingFurnishing}` : ""}
        </p>
        <p className="rt-muted text-sm">Agent: {c.listing.agent}</p>
      </div>

      {c.reason ? <p className="text-sm">{c.reason}</p> : null}

      {c.hold?.kind === "flex" || c.sizeFlex ? (
        <SizeFlexControl requestId={c.requestId} listingKey={c.listingKey} confirmed={c.sizeFlex ? `${c.sizeFlex.by} · ${dateAst(c.sizeFlex.at)}` : null} />
      ) : null}

      {first ? (
        <div>
          <p className="rt-eyebrow">Suggested opening message</p>
          <p className="mt-1 whitespace-pre-line text-sm">{c.message}</p>
        </div>
      ) : (
        <details className="text-sm">
          <summary className="rt-link cursor-pointer">Suggested message</summary>
          <p className="mt-1 whitespace-pre-line">{c.message}</p>
        </details>
      )}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        {c.waUrl ? (
          <OpenWhatsApp requestId={c.requestId} listingKey={c.listingKey} waUrl={c.waUrl} hasFollow={c.follow != null} />
        ) : (
          <span className="rt-muted">No usable WhatsApp number on this ask, so there&apos;s no link.</span>
        )}
      </p>

      <FollowUpButtons requestId={c.requestId} listingKey={c.listingKey} current={c.follow} feedback note={c.follow ? `${c.follow.by ?? "Signed in"} · ${dateAst(c.follow.at)}` : null} />
      {c.follow?.reason || c.follow?.note ? (
        <p className="rt-muted text-xs">
          {c.follow.reason ? `Reason: ${REASON_LABEL[c.follow.reason]}` : ""}
          {c.follow.reason && c.follow.note ? " · " : ""}
          {c.follow.note ?? ""}
        </p>
      ) : null}
    </section>
  );
}
