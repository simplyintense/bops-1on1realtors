import type { Metadata } from "next";
import Link from "next/link";
import { askBudgetLabel, FAIR, STRONG } from "@/realty/flow/automatch.ts";
import { furnishingLabel, parseFurnishing } from "@/realty/flow/furnishing.ts";
import { holdLabel, SIZE_IS_FROM_NOTE } from "@/realty/flow/size-gate.ts";
import { parseOwnerAgentFilter, type AgentAssignmentCount } from "@/realty/flow/automatch-scope.ts";
import { listingPriceLabel } from "@/realty/flow/live-match.ts";
import { dateAst } from "@/realty/node/group-posts.ts";
import { type AutomatchRow } from "@/realty/node/automatch.ts";
import { staffAutomatchWithLeads } from "@/realty/node/automatch-leads.ts";
import { groupLeadCards } from "@/realty/flow/automatch-leads.ts";
import { CARD_PAGE_SIZE, firstParam, hrefWithParams, pageWindow, slicePage, type QueryParams } from "@/realty/flow/pagination.ts";
import { PaginationBar } from "../pagination-bar";
import { Notice } from "../notice";
import { LeadCards } from "../desk/lead-cards";
import { PreviouslyEmailed } from "./previously-emailed";
import { viewer } from "../viewer";
import { HowItMatches } from "./how-it-matches";
import { ScoreBadge } from "./score-badge";
import { SizeFlexControl } from "./flex-button";

/**
 * 1on1 CRM Automatch: WhatsApp buyer and renter demand (the Supply & Demand store) matched against our active CRM listings,
 * each pair scored 0–100 (realty/flow/automatch.ts). Read only for any signed-in staff member: nothing is sent, and nothing is
 * written to the CRM. The lead cards' follow-up buttons follow the same rules as the desk (leadAccess). The default shows STRONG
 * and above; ?band=all adds FAIR to STRONG-1.
 */

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Automatch · 1on1 Realtors staff", robots: { index: false, follow: false } };

const beds = (n: number | null) => (n == null ? null : `${n} bed${n === 1 ? "" : "s"}`);
/** The Desk furnishing label, or null when the wording is missing or unknown (so the card stays uncluttered). */
const furnishLine = (raw: string | null | undefined) => {
  const kind = parseFurnishing(raw);
  return kind === "unknown" ? null : furnishingLabel(kind);
};

export default async function Automatch({ searchParams }: { searchParams: Promise<QueryParams> }) {
  const { email } = await viewer();
  const raw = await searchParams;
  const showHidden = (Array.isArray(raw.hidden) ? raw.hidden[0] : raw.hidden) === "1";
  const attention = firstParam(raw, "attention") === "1";
  const view = await staffAutomatchWithLeads({ email, showHidden, attention, agentFilter: firstParam(raw, "agent") });
  if (!("pairs" in view)) {
    return (
      <main className="mx-auto w-full max-w-6xl px-5 py-10">
        <Notice tone="error">Sign in to see Automatch.</Notice>
      </main>
    );
  }
  const all = (Array.isArray(raw.band) ? raw.band[0] : raw.band) === "all";
  const leads = view.leads;
  const shown = all ? view.pairs : view.pairs.filter((p) => p.band === "strong");
  const leadWindow = pageWindow({ page: raw.leadsPage, pageSize: CARD_PAGE_SIZE, total: leads.cards.length });
  const pairWindow = pageWindow({ page: raw.page, pageSize: CARD_PAGE_SIZE, total: shown.length });
  const leadPage = slicePage(leads.cards, leadWindow);
  const leadView = { ...leads, cards: leadPage, groups: groupLeadCards(leadPage) };
  const pagePairs = slicePage(shown, pairWindow);
  const previouslyWindow = pageWindow({ page: raw.previouslyPage, pageSize: CARD_PAGE_SIZE, total: view.previously.length });
  const previouslyPage = slicePage(view.previously, previouslyWindow);
  const hiddenToggle = hrefWithParams("/realty/automatch", raw, { hidden: showHidden ? undefined : "1", leadsPage: undefined });
  const strongHref = hrefWithParams("/realty/automatch", raw, { band: undefined, page: undefined, leadsPage: undefined, previouslyPage: undefined });
  const allHref = hrefWithParams("/realty/automatch", raw, { band: "all", page: undefined, leadsPage: undefined, previouslyPage: undefined });
  const agentChips = view.owner ? agentChipsOf(view.agentCounts ?? [], all, parseOwnerAgentFilter(true, firstParam(raw, "agent"))) : null;

  return (
    <main className="mx-auto w-full max-w-6xl px-5 py-10">
      <p className="rt-eyebrow">Read only</p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold">Automatch</h1>
        <div className="flex flex-wrap items-center gap-2">
          {view.owner ? (
            <Link href="/realty/automatch/how-it-scores" className="rt-btn">
              How it scores
            </Link>
          ) : null}
          <HowItMatches />
        </div>
      </div>
      <p className="rt-muted mt-3">
        {view.owner
          ? "WhatsApp buyer and renter requests matched against our active CRM listings, each pair scored 0–100. Read only: nothing here is sent, and nothing is written to the CRM."
          : "Matches for the listings you hold: WhatsApp buyer and renter requests matched against our active CRM listings, each pair scored 0–100. Read only: nothing here is sent, and nothing is written to the CRM."}
      </p>
      <p className="rt-muted mt-4 text-sm">
        Jump to:{" "}
        <Link href="/realty/digest" className="rt-link">
          Daily digest
        </Link>
        {" · "}
        <Link href="/realty/search" className="rt-link">
          Message Search (WA)
        </Link>
      </p>

      <ul className="mt-6 grid gap-4 md:grid-cols-4">
        <Stat label={`Score ${STRONG} and above`} value={view.strong} />
        <Stat label={`Score ${FAIR} to ${STRONG - 1}`} value={view.fair} />
        <Stat label="Active CRM listings" value={view.listings} />
        <Stat label="Demand considered" value={view.demand} />
      </ul>

      <nav aria-label="Score bands" className="mt-6 flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Scores:</span>
        <Link href={strongHref} className="rt-chip rt-band-strong" aria-pressed={!all}>
          {STRONG} and above
        </Link>
        <Link href={allHref} className="rt-chip rt-band-fair" aria-pressed={all}>
          {FAIR} and above
        </Link>
      </nav>

      {agentChips ? (
        <nav aria-label="Assigned to agents" className="mt-4 flex flex-wrap gap-2">
          <span className="rt-muted self-center text-sm">Assigned to agents:</span>
          {agentChips.map((c) => (
            <Link key={c.key} href={hrefWithParams("/realty/automatch", raw, { agent: c.value, page: undefined, leadsPage: undefined })} className="rt-chip" aria-pressed={c.active}>
              {c.label} · {c.count}
            </Link>
          ))}
        </nav>
      ) : null}

      {view.crmText ? (
        <div className="mt-6">
          <Notice tone="warn">{view.crmText}</Notice>
        </div>
      ) : null}

      <section className="mt-8" aria-labelledby="lead-cards-heading" data-tour="automatch-leads">
        <h2 id="lead-cards-heading" className="text-2xl font-semibold">
          Lead cards
        </h2>
        <p className="rt-muted mt-2 text-sm">
          {view.owner
            ? `Every strong match (${STRONG} and above): who asked, the listing and its agent (or the office), a suggested message, and the outcome buttons.`
            : `Strong matches (${STRONG} and above) on the listings you hold: who asked, the listing, a suggested message, and the outcome buttons.`}
        </p>
        <div className="mt-4">
          <LeadCards
            view={leadView}
            owner={view.owner}
            showHidden={showHidden}
            toggleHref={hiddenToggle}
            attention={attention}
            attentionHref={hrefWithParams("/realty/automatch", raw, { attention: attention ? undefined : "1", page: undefined, leadsPage: undefined })}
          />
          {leadWindow.total ? <PaginationBar path="/realty/automatch" raw={raw} window={leadWindow} param="leadsPage" /> : null}
        </div>
      </section>

      <section className="mt-8" aria-label="Pairs" data-tour="automatch-pairs">
        {pagePairs.length ? (
          <>
            <ol className="grid gap-4">
              {pagePairs.map((r, i) => (
                <PairCard key={`${r.ask.postId ?? "ask"}-${r.listingKey}-${pairWindow.offset + i}`} r={r} />
              ))}
            </ol>
            <PaginationBar path="/realty/automatch" raw={raw} window={pairWindow} />
          </>
        ) : view.crmText ? null : (
          <Notice>
            {view.owner
              ? all
                ? `No pairs at ${FAIR} and above right now.`
                : `No pairs at ${STRONG} and above right now. Try the ${FAIR} and above view.`
              : all
                ? `No matches at ${FAIR} and above for your listings right now.`
                : `No matches at ${STRONG} and above for your listings right now. Try the ${FAIR} and above view.`}
          </Notice>
        )}
      </section>

      <section className="mt-10" aria-labelledby="previously-emailed-heading">
        <h2 id="previously-emailed-heading" className="text-2xl font-semibold">
          Previously emailed
        </h2>
        <p className="rt-muted mt-2 text-sm">
          Matches you were emailed about that are no longer active, with the reason. You are not emailed about them again.
        </p>
        <div className="mt-4">
          <PreviouslyEmailed rows={previouslyPage} owner={view.owner} total={view.previously.length} />
          {previouslyWindow.total ? <PaginationBar path="/realty/automatch" raw={raw} window={previouslyWindow} param="previouslyPage" /> : null}
        </div>
      </section>
    </main>
  );
}

function PairCard({ r }: { r: AutomatchRow }) {
  const a = r.ask;
  const l = r.listing;
  const askFurnish = furnishLine(a.furnishing);
  const listingFurnish = furnishLine(l.furnishing);
  const askLine = [a.areaGuess ? null : a.area, beds(a.beds), a.type, askFurnish].filter(Boolean).join(" · ");
  const listingLine = [l.areaGuess ? null : l.area, listingPriceLabel(l) ?? "No price listed", beds(l.beds), listingFurnish].filter(Boolean).join(" · ");
  return (
    <li className="rt-card grid gap-4 p-4 md:grid-cols-[1fr_1fr_auto]">
      <div>
        <p className="rt-eyebrow">Asked · {a.listingType === "rent" ? "for rent" : "for sale"}</p>
        <p className="mt-1 font-medium">{askLine}</p>
        <p className="rt-muted text-sm">
          {a.budget != null ? askBudgetLabel(a.budget, a.currency) : "No budget given"} · last seen {dateAst(a.lastSeenAt)}
        </p>
        <p className="rt-muted text-sm">
          From {a.senderName ?? "unnamed"} · {a.senderPhone}
        </p>
        {r.ourAgent ? <p className="rt-chip mt-2 inline-flex text-xs">1on1 agent</p> : null}
        {a.postId ? (
          <Link href={`/realty/posts/${a.postId}`} className="rt-link text-sm">
            Stored post
          </Link>
        ) : null}
      </div>
      <div>
        <p className="rt-eyebrow">Our listing</p>
        <p className="mt-1 font-medium">
          {l.url ? (
            <a href={l.url} className="rt-link" target="_blank" rel="noopener noreferrer">
              {l.title}
            </a>
          ) : (
            l.title
          )}
        </p>
        <p className="rt-muted text-sm">{listingLine}</p>
        <p className="rt-muted text-sm">Agent: {l.agentName ?? "Unassigned → office"}</p>
      </div>
      <div className="md:text-right">
        <ScoreBadge score={r.score} size="lg" />
        <p className="rt-muted text-xs">{r.band === "strong" ? `${STRONG} and above` : `${FAIR} to ${STRONG - 1}`}</p>
        <p className="rt-muted text-xs">{r.posts === 1 ? "1 post" : `${r.posts} posts`}</p>
        {r.asked > 1 ? <p className="rt-muted text-xs">Asked {r.asked} times</p> : null}
        {r.listing.sizeIsFrom ? <p className="rt-chip mt-1 inline-flex text-xs">{SIZE_IS_FROM_NOTE}</p> : null}
        {r.sizeHold ? <p className="rt-chip mt-1 inline-flex text-xs">{holdLabel(r.sizeHold)}</p> : null}
        {a.postId && (r.sizeHold?.kind === "flex" || r.sizeFlex) ? (
          <SizeFlexControl requestId={a.postId} listingKey={r.listingKey} confirmed={r.sizeFlex ? `${r.sizeFlex.by} · ${dateAst(r.sizeFlex.at)}` : null} />
        ) : null}
      </div>
      <p className="rt-muted text-sm md:col-span-3">{r.reason}</p>
    </li>
  );
}

/**
 * The owner's agent chips for the current band: All (every agent's count together), then each assigned agent and Unassigned,
 * showing only those with a count in this band (the chip that's on stays even at 0). Counts are strong, or total when all bands.
 */
function agentChipsOf(counts: readonly AgentAssignmentCount[], all: boolean, filter: number | "unassigned" | null) {
  const countOf = (c: AgentAssignmentCount) => (all ? c.total : c.strong);
  const chips = [
    { key: "all", label: "All", value: undefined, count: counts.reduce((n, c) => n + countOf(c), 0), active: filter == null },
    ...counts.map((c) => {
      const active = c.agentId == null ? filter === "unassigned" : filter === c.agentId;
      return { key: c.agentId == null ? "unassigned" : `agent-${c.agentId}`, label: c.name, value: c.agentId == null ? "unassigned" : String(c.agentId), count: countOf(c), active };
    }),
  ];
  return chips.filter((c) => c.key === "all" || c.count > 0 || c.active);
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <li className="rt-card p-4">
      <span className="rt-muted block text-sm">{label}</span>
      <span className="mt-1 block text-3xl font-semibold">{value}</span>
    </li>
  );
}
