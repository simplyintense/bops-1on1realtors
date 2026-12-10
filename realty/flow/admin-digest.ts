import { bandOf } from "./automatch.ts";
import { sizeUnconfirmedMayBeEmailed } from "./size-gate.ts";
import { demandIdentityOf, isSuppressedSimilarAsk } from "./demand-identity.ts";
import { areSiblingListings, sameRequestForAlert, type HandledAlert } from "./alert-dedupe.ts";
import { askLine, leadCardId, leadMessage, listingPriceText, waUrlFor, type LeadInput } from "./automatch-leads.ts";
import { dateAst } from "./ast-time.ts";
import { isUsd } from "./fx.ts";
import { shortListingTitle } from "./listing-title.ts";
import type { StatusRow } from "./match-status.ts";
import type { Env } from "./env.ts";

/**
 * The admin match digest: ONE email to Crystal (the admin) with today's strong Automatch matches (75 and above), grouped by the
 * agent who holds each listing (the unassigned ones under "Office"). This module is the builder only: it returns the subject, a
 * plain-text body and a simple HTML body. It never sends. There is no mail transport anywhere in the realty code, and the
 * send switch below is read and refused, so a preview is all this can produce.
 *
 * Per match: the ask in plain words (area, budget, beds, type, sale or rent), a note when the ask was in US$, the posted time
 * (AST), the listing (short title, price, its link), the score, the suggested message (leadMessage, the same text as the desk), a
 * wa.me link with that message filled in (waUrlFor; "no usable number" says so and gives no link), and a link to the lead card on
 * the Desk (…/realty/desk#lead-…) where the outcome and reason are recorded.
 *
 * Excluded: anything below 75 or with no request id; any match that already has an outcome (any status row for its request and
 * listing); a later similar request on a listing already Contacted / Already in touch / Closed (or certain Not-a-fit reasons);
 * a match where the person asking is a 1on1 agent (those stay on the Automatch page, tagged, and are not emailed); anything hidden
 * by the agents' feedback (already gone from the rows: learnFromFeedback and applyFurtherFeedback run in automatchRun). One row per
 * request and listing, and one row per same WhatsApp demand (same sender or near-identical text) on a listing: the best score stands.
 * Nothing here reads the clock or the environment: the rows, the statuses and the environment (for the base URL and the send switch)
 * all come in as arguments.
 *
 * Portable: no node:*, no next, no bare process.
 */

/** Who the digest is addressed to (the admin). The address is here only, for the preview's To line. */
export const DIGEST_TO = "admin@1on1realtors.com";

/** The one switch that would enable a send. Only exactly "1" counts; it still does nothing in this build (digestSendState). */
export const DIGEST_SEND_FLAG = "ONEON1_ADMIN_DIGEST_SEND";

/** The Desk's public address when BOPS_PUBLIC_URL isn't set. */
export const DEFAULT_PUBLIC_URL = "https://bop.1on1realtors.com";

/** The refusal shown for --send, and the state a caller can show. Sending is off in this build, whatever the flag says. */
export const SEND_REFUSED = "Refused: sending the admin digest is off in this build. This command only renders a preview; nothing was sent.";

export type DigestMatch = {
  requestId: string;
  listingKey: string;
  score: number;
  /** The ask in plain words (askLine), e.g. "Looking to buy a 3-bed townhouse in Maraval, around TT$4.3m". */
  ask: string;
  /** When the ask was posted, in AST ("2026-11-14 08:00 AST"), or "" when the time is unreadable. */
  posted: string;
  /** The ask was in US$: the note is shown. */
  usd: boolean;
  /** Who asked, as the store has it (name and firm), or "Name not given". The number is only in the wa.me link. */
  from: string;
  listing: { title: string; price: string | null; url: string | null };
  /** The suggested opening message (leadMessage), with the short title. */
  message: string;
  /** https://wa.me/<digits>?text=… for Crystal's own browser, or null when there's no usable number. */
  waUrl: string | null;
  /** The lead card on the Desk, by its anchor: <base>/realty/desk#lead-…. */
  deskUrl: string;
};

export type DigestGroup = { agent: string; office: boolean; matches: DigestMatch[] };

export type AdminDigest = {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Matches in the digest (after the exclusions and the dedupe). */
  matches: number;
  /** Agent groups, Office last. */
  agents: number;
  groups: DigestGroup[];
};

/** The public base URL for the Desk links: BOPS_PUBLIC_URL without a trailing slash, else the default. */
export function publicBaseUrl(env: Env): string {
  const raw = (env.BOPS_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(raw) ? raw : DEFAULT_PUBLIC_URL;
}

/**
 * The send switch: whether ONEON1_ADMIN_DIGEST_SEND is exactly "1", and that sending is off. `sending` is always false in this
 * build: there's no transport to turn on, so the flag changes nothing but what this reports.
 */
export function digestSendState(env: Env): { flagOn: boolean; sending: false; message: string } {
  return { flagOn: env[DIGEST_SEND_FLAG] === "1", sending: false, message: SEND_REFUSED };
}

/** The command-line flags the digest CLI reads: --out and --txt (file paths), and --send (refused). Pure: the argv comes in. */
export function parseDigestArgs(argv: readonly string[]): { send: boolean; out: string | null; txt: string | null } {
  const value = (name: string): string | null => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  return { send: argv.includes("--send"), out: value("out"), txt: value("txt") };
}

function identityOfLead(r: LeadInput) {
  return demandIdentityOf(
    {
      area: r.ask.area,
      development: null,
      beds: r.ask.beds,
      bedsMax: r.ask.bedsMax ?? null,
      price: r.ask.budget,
      currency: r.ask.currency,
      type: r.ask.type,
      listingType: r.ask.listingType,
    },
    { sender: r.ask.senderPhone, text: r.ask.originalText, at: r.ask.postedAt ?? r.ask.lastSeenAt },
  );
}

function leadAskOfRequest(rows: readonly LeadInput[], statuses: readonly StatusRow[]): (requestId: string) => ReturnType<typeof identityOfLead> | null {
  const fromRows = new Map<string, LeadInput>();
  for (const r of rows) {
    if (r.ask.postId && !fromRows.has(r.ask.postId)) fromRows.set(r.ask.postId, r);
  }
  return (requestId: string) => {
    const row = fromRows.get(requestId);
    if (row) return identityOfLead(row);
    const st = statuses.find((s) => s.requestId === requestId && s.context?.askArea);
    if (!st?.context) return null;
    const c = st.context;
    return demandIdentityOf(
      {
        area: c.askArea,
        development: null,
        beds: c.askBeds ?? null,
        bedsMax: c.askBedsMax ?? null,
        price: c.askBudget ?? null,
        currency: c.askCurrency ?? null,
        type: c.askType ?? null,
        listingType: c.askListingType ?? null,
      },
      { sender: c.askSender ?? null, text: c.askText ?? null },
    );
  };
}

/**
 * The strong rows that go in the digest (and in agent alerts): one per request and listing (the best score stands),
 * score 75 and above, with a request id, no outcome yet, not a suppressed similar later request, and not a 1on1
 * agent asking another 1on1 listing. Same-demand reposts on one listing fold to the best row (sameRequestForAlert: the same sender or
 * near-identical text, or a cross-sender repost of a long request). Sibling units of one request (alert-dedupe.ts areSiblingListings)
 * fold to one row: the representative is the one already sent (`handled`), else the better score, then the lower listing id, then the
 * earlier row. The others are listed on the row's `siblings`. Best first.
 */
export function digestRows<T extends LeadInput>(rows: readonly T[], statuses: readonly StatusRow[], include: (r: T) => boolean = isStrongRow, handled: readonly HandledAlert[] = []): T[] {
  const actioned = new Set(statuses.map((s) => `${s.requestId}|${s.listingKey}`));
  const askOfRequest = leadAskOfRequest(rows, statuses);
  const bestExact = new Map<string, T>();
  for (const r of rows) {
    if (!include(r) || !r.ask.postId) continue;
    if (r.ourAgent) continue;
    const key = `${r.ask.postId}|${r.listingKey}`;
    if (actioned.has(key)) continue;
    if (isSuppressedSimilarAsk(r.listingKey, identityOfLead(r), statuses, askOfRequest)) continue;
    const prev = bestExact.get(key);
    if (!prev || r.score > prev.score) bestExact.set(key, r);
  }
  const candidates = [...bestExact.values()].sort((a, b) => b.score - a.score || Date.parse(postedOf(b)) - Date.parse(postedOf(a)));
  const kept: T[] = [];
  for (const r of candidates) {
    const ident = identityOfLead(r);
    const hit = kept.find((k) => k.listingKey === r.listingKey && sameRequestForAlert(identityOfLead(k), ident));
    if (!hit) kept.push(r);
  }
  return foldSiblingUnits(kept, handled);
}

/** Whether two rows are the same request for the sibling fold: the same ask id, or the same demand (alert-dedupe.ts). */
function sameRequestRow(a: LeadInput, b: LeadInput): boolean {
  if (a.ask.postId && a.ask.postId === b.ask.postId) return true;
  return sameRequestForAlert(identityOfLead(a), identityOfLead(b));
}

/** A CRM listing id as a number, when it is all digits (the lower id wins a tie); null otherwise. */
const numericId = (id: string | undefined): number | null => (id && /^\d+$/.test(id) ? Number(id) : null);

/**
 * The sibling pass on the kept rows (best first): a row folds into a kept row for the same request when the listings are sibling
 * units (areSiblingListings). The representative of each group is the row already sent (a handled pair), else the better score,
 * else the lower numeric listing id, else the earlier row. A winning row takes the group's place (the slot of the row it replaces),
 * and the others are copied onto it as `siblings`. Output is best score first, ties in slot order. Rows with no siblings are
 * returned as they came.
 */
function foldSiblingUnits<T extends LeadInput>(kept: readonly T[], handled: readonly HandledAlert[]): T[] {
  const sent = new Set<string>();
  for (const h of handled) {
    sent.add(`${h.requestId}|${h.listingKey}`);
    if (h.listingId) sent.add(`${h.requestId}|${h.listingId}`);
  }
  const isHandled = (r: T): boolean => {
    const id = r.ask.postId;
    if (!id) return false;
    return sent.has(`${id}|${r.listingKey}`) || (!!r.listing.id && sent.has(`${id}|${r.listing.id}`));
  };
  const winsOver = (r: { row: T; pos: number }, k: { row: T; pos: number }): boolean => {
    const hr = isHandled(r.row);
    const hk = isHandled(k.row);
    if (hr !== hk) return hr;
    if (r.row.score !== k.row.score) return r.row.score > k.row.score;
    const ir = numericId(r.row.listing.id);
    const ik = numericId(k.row.listing.id);
    if (ir != null && ik != null && ir !== ik) return ir < ik;
    return r.pos < k.pos;
  };
  const units: { rep: { row: T; pos: number }; slot: number; folded: T[] }[] = [];
  kept.forEach((row, pos) => {
    const u = units.find((x) => sameRequestRow(x.rep.row, row) && areSiblingListings(x.rep.row.listing, row.listing));
    if (!u) {
      units.push({ rep: { row, pos }, slot: pos, folded: [] });
      return;
    }
    if (winsOver({ row, pos }, u.rep)) {
      u.folded.push(u.rep.row);
      u.rep = { row, pos };
    } else {
      u.folded.push(row);
    }
  });
  const out = units.map((u) => ({
    score: u.rep.row.score,
    slot: u.slot,
    row: u.folded.length ? { ...u.rep.row, siblings: u.folded.map(siblingOf) } : u.rep.row,
  }));
  out.sort((a, b) => b.score - a.score || a.slot - b.slot);
  return out.map((x) => x.row);
}

/** A folded sibling as the alert's "Also matches" line reads it: its id, its short title and its listing url. */
function siblingOf(r: LeadInput): { id?: string; title: string; url: string | null } {
  return { ...(r.listing.id ? { id: r.listing.id } : {}), title: shortListingTitle(r.listing), url: r.listing.url };
}

/** A strong row (75 and above): what the digest and the strong alerts read. */
/** The strong rows the alerts and the digest take. A row whose size is unconfirmed is taken only while it is still strong after the penalty. */
const isStrongRow = (r: LeadInput): boolean => (r.sizeUnknown ? sizeUnconfirmedMayBeEmailed(bandOf(r.score)) : bandOf(r.score) === "strong");

/**
 * Request/listing keys that folded under a kept digest row, so they can be recorded as suppressed rather than emailed later. These
 * are the included rows that are neither kept nor actioned and that fold under a kept row by the same rules digestRows uses: the same
 * listing with the same request (sameRequestForAlert), or a sibling unit of the same request (areSiblingListings). A pair that is
 * kept itself (the same request and listing key) is never listed. Pass digestRows' output as `kept`, with the same `include`.
 */
export function foldedAlertSiblings<T extends LeadInput>(rows: readonly T[], kept: readonly T[], statuses: readonly StatusRow[], include: (r: T) => boolean = isStrongRow): { requestId: string; listingKey: string; listingId?: string }[] {
  const keepKeys = new Set(kept.map((r) => `${r.ask.postId}|${r.listingKey}`));
  const actioned = new Set(statuses.map((s) => `${s.requestId}|${s.listingKey}`));
  const out: { requestId: string; listingKey: string; listingId?: string }[] = [];
  for (const r of rows) {
    if (!include(r) || !r.ask.postId) continue;
    const key = `${r.ask.postId}|${r.listingKey}`;
    if (keepKeys.has(key) || actioned.has(key)) continue;
    const ident = identityOfLead(r);
    const folds = kept.some(
      (k) =>
        (k.listingKey === r.listingKey && sameRequestForAlert(identityOfLead(k), ident)) ||
        (sameRequestRow(k, r) && areSiblingListings(k.listing, r.listing)),
    );
    if (folds) {
      out.push({ requestId: r.ask.postId, listingKey: r.listingKey, ...(r.listing.id ? { listingId: r.listing.id } : {}) });
    }
  }
  return out;
}

const postedOf = (r: LeadInput): string => r.ask.postedAt ?? r.ask.lastSeenAt;

function matchOf(r: LeadInput, baseUrl: string): DigestMatch {
  const message = leadMessage(r);
  const requestId = r.ask.postId as string;
  const who = [r.ask.senderName, r.ask.firm].filter((x): x is string => !!x && x.trim() !== "").join(" · ");
  return {
    requestId,
    listingKey: r.listingKey,
    score: r.score,
    ask: askLine(r.ask),
    posted: dateAst(postedOf(r)),
    usd: isUsd(r.ask.currency),
    from: who || "Name not given",
    listing: { title: shortListingTitle(r.listing), price: listingPriceText(r.listing, r.ask.listingType), url: r.listing.url },
    message,
    waUrl: waUrlFor(r.ask.senderPhone, message),
    deskUrl: `${baseUrl}/realty/desk#${leadCardId(requestId, r.listingKey)}`,
  };
}

/** The digest's groups: by holding agent, named agents A to Z, then Office (unassigned) last. Matches keep their order. */
export function groupByAgent(matches: readonly { agentId: number | null; agentName: string | null; match: DigestMatch }[]): DigestGroup[] {
  const groups = new Map<string, DigestGroup>();
  for (const m of matches) {
    const office = m.agentId == null;
    const agent = office ? "Office (unassigned listings)" : (m.agentName ?? "Agent");
    const key = office ? "office" : `agent:${m.agentId}`;
    const g = groups.get(key) ?? { agent, office, matches: [] };
    g.matches.push(m.match);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => Number(a.office) - Number(b.office) || a.agent.localeCompare(b.agent));
}

/** The opening, written as from Miles. Kept plain: no bots, no AI, no tools' names; WhatsApp links are for forwarding. */
export const INTRO_HELLO = "Hi Crystal,";
export const INTRO_BODY = [
  "Here are today's strong matches for our listings, grouped by the agent who holds each one. For each match there is a short summary, a suggested message, a WhatsApp link with that message filled in, and a link to the Desk where you can record how it went.",
  "Please have a look and let me know if you'd rather forward these to the agents yourself, or if you'd like the agents to follow up from the Desk.",
];
export const INTRO_EMPTY = "There are no new strong matches waiting for a follow-up today, so nothing needs forwarding.";

/** The subject: "Today's listing matches (3)". */
export function digestSubject(n: number): string {
  return `Today's listing matches (${n})`;
}

/** The digest for these rows: the subject, the plain-text and HTML bodies, and the groups. Pure: nothing is sent. */
export function buildAdminDigest(rows: readonly LeadInput[], o: { statuses: readonly StatusRow[]; baseUrl: string }): AdminDigest {
  const picked = digestRows(rows, o.statuses).map((r) => ({ agentId: r.listing.agentId, agentName: r.listing.agentName ?? null, match: matchOf(r, o.baseUrl) }));
  const groups = groupByAgent(picked);
  const matches = picked.length;
  return {
    to: DIGEST_TO,
    subject: digestSubject(matches),
    text: renderText(groups, matches),
    html: renderHtml(groups, matches),
    matches,
    agents: groups.length,
    groups,
  };
}

/* ---------------- Plain text ---------------- */

/*
 * The plain text and the HTML say the same words, in the same order: digestTextFromHtml(html) and text agree once whitespace is
 * collapsed (the test checks it). So the headings carry no decoration (no dashes), and every link shows its own URL.
 */

function renderText(groups: readonly DigestGroup[], matches: number): string {
  const out: string[] = [INTRO_HELLO, ""];
  if (matches) out.push(...INTRO_BODY.flatMap((p) => [p, ""]));
  else out.push(INTRO_EMPTY, "");
  for (const g of groups) {
    out.push(`${g.agent}: ${countWord(g.matches.length)}`, "");
    g.matches.forEach((m, i) => out.push(...matchText(m, i + 1), ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** "1 match" or "2 matches". */
const countWord = (n: number): string => `${n} match${n === 1 ? "" : "es"}`;

const NO_PRICE = "no price listed";
const NO_POSTED = "time not given";
const NO_LINK = "no link on file";
const NO_WA = "No usable WhatsApp number on this ask, so there's no link.";
const WA_LABEL = "WhatsApp, with the message filled in (opens in your own browser):";
const DESK_LABEL = "Record how it went on the Desk:";
const NOTE_USD = "this ask was in US$; the TT$ figure is the fixed-rate equivalent.";

function matchText(m: DigestMatch, n: number): string[] {
  const lines = [`${n}. ${m.listing.title}`];
  lines.push(`   Price: ${m.listing.price ?? NO_PRICE}`);
  lines.push(`   Ask: ${m.ask}`);
  if (m.usd) lines.push(`   Note: ${NOTE_USD}`);
  lines.push(`   Posted: ${m.posted || NO_POSTED}`);
  lines.push(`   From: ${m.from}`);
  lines.push(`   Listing: ${m.listing.url ?? NO_LINK}`);
  lines.push(`   Score: ${m.score}`);
  lines.push("   Suggested message:");
  lines.push(`     ${m.message}`);
  lines.push(m.waUrl ? `   ${WA_LABEL} ${m.waUrl}` : `   ${NO_WA}`);
  lines.push(`   ${DESK_LABEL} ${m.deskUrl}`);
  return lines;
}

/* ---------------- HTML ---------------- */

/** Text escaped for HTML (element text and attribute values). */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/**
 * The HTML body, for pasting into an email draft that rejects any style attribute: only p, h3, ul, li, a, br and strong (plus the
 * html and body wrapper), and href is the only attribute, on a. No inline CSS, no class, no id. The mail client adds the signature.
 */
function renderHtml(groups: readonly DigestGroup[], matches: number): string {
  const e = escapeHtml;
  const paras = matches ? INTRO_BODY : [INTRO_EMPTY];
  const body = groups.map((g) => `<h3>${e(g.agent)}: ${e(countWord(g.matches.length))}</h3>` + g.matches.map((m, i) => matchHtml(m, i + 1)).join("")).join("");
  return ["<!doctype html>", "<html><body>", `<p>${e(INTRO_HELLO)}</p>`, ...paras.map((p) => `<p>${e(p)}</p>`), body, "</body></html>"].join("\n");
}

function matchHtml(m: DigestMatch, n: number): string {
  const e = escapeHtml;
  const items = [
    `<li><strong>Price:</strong> ${e(m.listing.price ?? NO_PRICE)}</li>`,
    `<li><strong>Ask:</strong> ${e(m.ask)}</li>`,
    m.usd ? `<li><strong>Note:</strong> ${e(NOTE_USD)}</li>` : "",
    `<li><strong>Posted:</strong> ${e(m.posted || NO_POSTED)}</li>`,
    `<li><strong>From:</strong> ${e(m.from)}</li>`,
    `<li><strong>Listing:</strong> ${m.listing.url ? `<a href="${e(m.listing.url)}">${e(m.listing.url)}</a>` : e(NO_LINK)}</li>`,
    `<li><strong>Score:</strong> ${m.score}</li>`,
  ].join("");
  const wa = m.waUrl ? `<p>${e(WA_LABEL)} <a href="${e(m.waUrl)}">${e(m.waUrl)}</a></p>` : `<p>${e(NO_WA)}</p>`;
  return (
    `<p><strong>${n}. ${e(m.listing.title)}</strong></p>` +
    `<ul>${items}</ul>` +
    `<p><strong>Suggested message:</strong><br>${e(m.message)}</p>` +
    wa +
    `<p>${e(DESK_LABEL)} <a href="${e(m.deskUrl)}">${e(m.deskUrl)}</a></p>`
  );
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * The words of an HTML body as plain text: line breaks at <br>, </p>, </li>, </h3> and </ul>, the tags dropped, and the entities
 * decoded. The plain-text body and this must say the same words (the test checks them, whitespace collapsed). Pure.
 */
export function digestTextFromHtml(html: string): string {
  const withBreaks = html.replace(/<br\s*\/?>|<\/(?:p|li|h3|ul)>/gi, "\n");
  return withBreaks
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (_, name: string) => {
      if (name[0] === "#") return String.fromCodePoint(name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10));
      return HTML_ENTITIES[name.toLowerCase()] ?? `&${name};`;
    })
    .replace(/\n{2,}/g, "\n");
}
