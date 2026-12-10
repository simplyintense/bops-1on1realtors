import { sameDemandAsk } from "./ask-match.ts";
import { normalizeAskText, sameDemandIdentity, withinFoldWindow, type DemandIdentity } from "./demand-identity.ts";
import type { LeadInput } from "./automatch-leads.ts";

/**
 * The alert dedupe rules, on top of the demand identity (demand-identity.ts). Two things make one alert serve two rows:
 *
 *  1. Sibling units: one request matches two listings that are the same building sold as units (the CRM filed them as
 *     "… (Ground Floor East)" and "… (Ground Floor West)"): the same agent, price, beds, type and furnishing, and the same title
 *     once the floor, the compass word and the unit number are taken out. The area is not compared: siblings can be filed under
 *     different areas. One alert names the others.
 *  2. Cross-sender reposts: the same client request posted by two different brokers (different phones), with near-identical long
 *     text and the same facts. sameDemandIdentity keeps different phones apart on purpose; this rule applies only to the alert
 *     dedupe (digestRows and foldedAlertSiblings in admin-digest.ts), never to the Automatch page folding.
 *
 * Different people asking for the same listing are NOT folded by either rule: the text must match, so a second buyer is still
 * a second alert.
 *
 * Portable: no node:*, no next, no bare process. Pure: the clock comes in as an argument.
 */

/** A stem shorter than this is too little to call two titles siblings (a bare "Villas" is not a building). */
export const SIBLING_STEM_MIN = 8;

/** Cross-sender repost: each text, once normalized, must be at least this many characters (a short "3 bed west" never folds). */
export const CROSS_SENDER_MIN_TEXT = 200;

/** Cross-sender repost: word-set Jaccard similarity of the two normalized texts, at or above this. */
export const CROSS_SENDER_MIN_SIMILARITY = 0.7;

/** A sent record's key for the alert dedupe: the request, the listing key and, when the record has it, the CRM listing id. */
export type HandledAlert = { requestId: string; listingKey: string; listingId?: string };

/** Floor words: "Ground Floor", "Third Floor", "1st Floor", a bare "Floor". */
const FLOOR_PHRASE_RE = /\b(?:ground|first|second|third|fourth|fifth|top|upper|lower|\d+(?:st|nd|rd|th))\s+floor\b/g;
const FLOOR_WORD_RE = /\bfloor\b/g;
const COMPASS_RE = /\b(?:east|west|north|south)\b/g;
/** An identifier after a unit word: a number ("Unit 4", "Apt 12B") or a single letter ("Unit A"), never a plain word. */
const IDENT = String.raw`(?:\d[a-z0-9]*|[a-z](?![a-z0-9]))`;
const UNIT_RE = new RegExp(String.raw`\b(?:unit|apt|apartment|suite|lot|block|phase|no)\.?\s*#?\s*${IDENT}\b|#\s*${IDENT}`, "g");

/**
 * The title's stem for the sibling test: lower-case, with "(…)" groups, floor words, compass words and unit numbers taken out,
 * then only letters and digits, single spaces. Titles that differ only by an en dash, a hyphen or punctuation give the same stem.
 */
export function siblingStem(title: string): string {
  const s = (title ?? "")
    .toLowerCase()
    .replace(/\([^()]*\)/g, " ")
    .replace(FLOOR_PHRASE_RE, " ")
    .replace(FLOOR_WORD_RE, " ")
    .replace(COMPASS_RE, " ")
    .replace(UNIT_RE, " ");
  return s.replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

/** A text attribute compared as a value: trimmed and lower-cased, or null when empty. */
const attr = (s: string | null | undefined): string | null => {
  const t = (s ?? "").trim().toLowerCase();
  return t === "" ? null : t;
};

/**
 * Two listings that are sibling units of one building: different CRM ids, the same agent, the same price (TTD equivalent when
 * there is one), the same beds (both given), the same type word and furnishing (null matches null), and the same siblingStem of at
 * least SIBLING_STEM_MIN characters. The area is not compared. Pure.
 */
export function areSiblingListings(a: LeadInput["listing"], b: LeadInput["listing"]): boolean {
  if (!a.id || !b.id || a.id === b.id) return false;
  if (a.agentId == null || a.agentId !== b.agentId) return false;
  const priceA = a.ttdEquiv ?? a.price;
  const priceB = b.ttdEquiv ?? b.price;
  if (priceA == null || priceB == null || priceA !== priceB) return false;
  if (a.beds == null || b.beds == null || a.beds !== b.beds) return false;
  if (attr(a.type) !== attr(b.type)) return false;
  if (attr(a.furnishing) !== attr(b.furnishing)) return false;
  const stem = siblingStem(a.title);
  return stem.length >= SIBLING_STEM_MIN && stem === siblingStem(b.title);
}

/** The normalized words of a text (longer than one character), as a set. */
function wordSet(text: string): Set<string> {
  return new Set(text.split(" ").filter((w) => w.length > 1));
}

/** Word-set Jaccard similarity: |A ∩ B| / |A ∪ B|, 0 when both are empty. */
function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * The same request posted again by a different sender: the same ask (sameDemandAsk), within the fold window, both texts at least
 * CROSS_SENDER_MIN_TEXT characters once normalized, and a word-set similarity of at least CROSS_SENDER_MIN_SIMILARITY. The sender is
 * not compared here: that is the point of the rule. Pure; nowMs is the clock for a missing time, as in sameDemandIdentity.
 */
export function sameRequestAcrossSenders(a: DemandIdentity, b: DemandIdentity, nowMs?: number): boolean {
  if (!sameDemandAsk(a, b)) return false;
  if (!withinFoldWindow(a.at ?? null, b.at ?? null, nowMs)) return false;
  const x = normalizeAskText(a.text);
  const y = normalizeAskText(b.text);
  if (x.length < CROSS_SENDER_MIN_TEXT || y.length < CROSS_SENDER_MIN_TEXT) return false;
  return jaccard(wordSet(x), wordSet(y)) >= CROSS_SENDER_MIN_SIMILARITY;
}

/** The alert dedupe's "same request": the demand identity (same sender or near-identical text), or a cross-sender repost. Pure. */
export function sameRequestForAlert(a: DemandIdentity, b: DemandIdentity, nowMs?: number): boolean {
  return sameDemandIdentity(a, b, nowMs) || sameRequestAcrossSenders(a, b, nowMs);
}

/** The keys of the sent records (kind "sent" only): what an alert for a pair has already done. */
export function handledOfSent<T extends { requestId: string; listingKey: string; listingId?: string; kind: string }>(rows: readonly T[]): HandledAlert[] {
  return rows
    .filter((r) => r.kind === "sent")
    .map((r) => ({ requestId: r.requestId, listingKey: r.listingKey, ...(r.listingId ? { listingId: r.listingId } : {}) }));
}
