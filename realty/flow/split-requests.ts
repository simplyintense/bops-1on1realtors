// Splits one post that holds several separate clients' requests into one text per request.
// Pure and portable: no node:* and no next imports. Values are never imported from ./periskope.ts (only types), so there is no cycle.
import type { Interpretation } from "./periskope.ts";

export const MAX_SPLIT_PARTS = 8;

export type RequestPart = { index: number /* 1-based */; text: string };

export type PartReader = (text: string) => Pick<Interpretation, "kind" | "facts">;

/** A stable id for one part of a split post: the same parent and index always give the same id. */
export const childMessageId = (parentMessageId: string, index: number): string => `${parentMessageId}#r${index}`;

const MIN_BODY_CHARS = 60;
const MAX_HEADING_CHARS = 70;
const MAX_PREAMBLE_CHARS = 200;

// Keeps letters, digits, spaces and the punctuation a request heading or item uses; drops emoji, asterisks, underscores, check marks, bullets and the like.
const DECORATION = /[^\p{L}\p{N}\s\-–—:.,'’&()/#]/gu;

// A request heading: optional qualifier words, then search / wanted / request (singular or plural), optionally a number, then a dash or colon and a place.
const QUALIFIER = "(?:short-term|long-term|rental|rent|sale|buy|buyer|purchase|property|house|apartment|land|commercial|office)";
const HEADING = new RegExp(`^(?:${QUALIFIER}\\s+){0,3}(?:search|searches|wanted|request|requests)(?:\\s+\\d+)?(?:\\s*[-–—:]\\s*.*)?$`, "i");

// A numbered item start: "1." "2)" "3:" "4 -", "#1", "Client 1", "Request 1".
const ITEM = /^(?:(?:client|request|item)\s*#?\s*(\d+)\b\s*[:.)\-]?|#\s*(\d+)\b\s*[:.)\-]?|(\d+)\s*[).:\-]\s+)/i;

// A paragraph that opens a request.
const OPENER = /^(?:looking for|seeking|in search of|searching for|wanted|needs?|requires?|client (?:needs|wants))\b/i;

/** The line with decoration removed and spaces collapsed. */
function plain(line: string): string {
  return line.replace(DECORATION, "").replace(/\s+/g, " ").trim();
}

function isHeading(line: string): boolean {
  const text = plain(line).replace(/#/g, "").trim();
  return text.length <= MAX_HEADING_CHARS && HEADING.test(text);
}

function itemNumber(line: string): number | null {
  const m = ITEM.exec(plain(line));
  if (!m) return null;
  return Number(m[1] ?? m[2] ?? m[3]);
}

/** Blank-line-separated paragraphs, each as its own lines. */
function paragraphsOf(lines: readonly string[]): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      if (current.length) out.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length) out.push(current);
  return out;
}

const textOf = (lines: readonly string[]): string => lines.join("\n").trim();

/** True when the text states an area, a type, beds or a budget. */
function carriesFacts(text: string, read: PartReader): boolean {
  const f = read(text).facts;
  return f.area != null || f.type != null || f.beds != null || f.budget != null;
}

function sameNormalised(a: string, b: string): boolean {
  return a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The parts one structure cuts a post into, or null when that structure does not apply (fewer than two parts, or a preamble that carries facts). */
type Cut = { parts: string[] } | null;

function headingCut(lines: readonly string[], read: PartReader): Cut {
  const starts = lines.flatMap((l, i) => (isHeading(l) ? [i] : []));
  if (starts.length < 2) return null;
  const preamble = textOf(lines.slice(0, starts[0]));
  if (preamble && carriesFacts(preamble, read)) return null;
  const parts = starts.map((s, k) => textOf(lines.slice(s, starts[k + 1] ?? lines.length)));
  return { parts };
}

/**
 * A budget stated once, in a trailing paragraph that belongs to the whole post ("Budget 3M for either"), is not the last part's budget.
 * True when the last part's own first paragraph has no budget and a paragraph kept after it does, so that part is not split off.
 */
function sharedBudgetTail(first: readonly string[], kept: readonly (readonly string[])[], read: PartReader): boolean {
  if (read(textOf(first)).facts.budget != null) return false;
  return kept.some((para) => read(textOf(para)).facts.budget != null);
}

function numberedCut(lines: readonly string[], read: PartReader): Cut {
  const items: { at: number; n: number }[] = [];
  lines.forEach((l, i) => {
    const n = itemNumber(l);
    if (n !== null) items.push({ at: i, n });
  });
  if (items.length < 2) return null;
  if (items.some((it, k) => it.n !== k + 1)) return null;

  const preambleLines = lines.slice(0, items[0].at);
  const preamble = textOf(preambleLines);
  if (preamble && carriesFacts(preamble, read)) return null;
  const prefix = preamble && preamble.length <= MAX_PREAMBLE_CHARS ? `${preamble}\n\n` : "";

  const parts: string[] = [];
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    const end = items[k + 1]?.at ?? lines.length;
    let own = lines.slice(it.at, end);
    if (k === items.length - 1) {
      // The last item keeps its first paragraph, then only later paragraphs that still carry request facts (a closing line is not part of the request).
      const paras = paragraphsOf(own);
      const kept: string[][] = [paras[0]];
      for (const para of paras.slice(1)) {
        if (!carriesFacts(textOf(para), read)) break;
        kept.push(para);
      }
      if (sharedBudgetTail(kept[0], kept.slice(1), read)) return null;
      own = kept.flat();
    }
    parts.push(prefix + textOf(own));
  }
  return { parts };
}

function openerCut(lines: readonly string[], read: PartReader): Cut {
  const paras = paragraphsOf(lines);
  const starts = paras.flatMap((p, i) => (OPENER.test(plain(p[0])) ? [i] : []));
  if (starts.length < 2) return null;
  const preambleParas = paras.slice(0, starts[0]);
  const preamble = textOf(preambleParas.flat());
  if (preamble && carriesFacts(preamble, read)) return null;
  const prefix = preamble && preamble.length <= MAX_PREAMBLE_CHARS ? `${preamble}\n\n` : "";
  const lastStart = starts[starts.length - 1];
  if (sharedBudgetTail(paras[lastStart], paras.slice(lastStart + 1), read)) return null;
  const parts = starts.map((s, k) => prefix + textOf(paras.slice(s, starts[k + 1] ?? paras.length).flat()).replace(/\n\s*\n/g, "\n\n"));
  return { parts };
}

/**
 * The parts of a post that holds several requests, or null when it is not clearly a multi-request post.
 * The first structure that yields two or more parts decides: headings, then numbered items, then paragraphs that open a request.
 * Every part must read as its own buyer request with its own area and its own type, beds or budget; otherwise the whole post is not split.
 */
export function splitRequestParts(body: string, read: PartReader, isListing: (text: string) => boolean): RequestPart[] | null {
  const text = body.replace(/\r\n?/g, "\n");
  if (text.trim().length < MIN_BODY_CHARS) return null;
  const lines = text.split("\n").map((l) => l.trimEnd());
  if (lines.filter((l) => l.trim() !== "").length < 2) return null;

  const cut = headingCut(lines, read) ?? numberedCut(lines, read) ?? openerCut(lines, read);
  if (!cut) return null;

  const { parts } = cut;
  if (parts.length < 2 || parts.length > MAX_SPLIT_PARTS) return null;
  if (isListing(text)) return null;

  const seen: string[] = [];
  for (const part of parts) {
    const reading = read(part);
    const f = reading.facts;
    if (reading.kind !== "buyer_request") return null;
    if (f.area == null) return null;
    if (f.type == null && f.beds == null && f.budget == null) return null;
    if (seen.some((s) => sameNormalised(s, part))) return null;
    seen.push(part);
  }
  return parts.map((t, i) => ({ index: i + 1, text: t }));
}
