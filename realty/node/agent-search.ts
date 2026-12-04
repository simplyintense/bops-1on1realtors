import { createHash, timingSafeEqual } from "node:crypto";
import { areaKey } from "../flow/areas.ts";
import { publicBaseUrl } from "../flow/admin-digest.ts";
import type { DeskCriteria, DeskResult, PropertyType } from "../flow/market-desk.ts";
import { parseListingType } from "../flow/knowledge.ts";
import type { CoBrokeHit } from "../flow/market-search.ts";
import { staffMarketSearch } from "./market-desk.ts";
import { requestIdOf } from "./periskope-store.ts";
import { SearchInputError, searchInputFrom, withSearchStore, type Side, type SearchInput, type SearchRow } from "./search-store.ts";
import type { PlaceIndex } from "../flow/place-index.ts";
import { rowPlaceOf, type AreaPlace } from "../flow/search-places.ts";
import { furnishedCodeOf, type FurnishedCode } from "../flow/search-filters.ts";
import { placeIndexFor, readAreaFilter } from "./search-places.ts";

/**
 * The read-only search the 1on1 Realtors staff MCP calls, server to server, so signed-in realtors can search the WhatsApp
 * supply and demand from ChatGPT. It is not behind the Google gate: it proves itself by a bearer token (BOPS_MCP_TOKEN) and
 * nothing else. Every signed-in 1on1 staff user gets the same data: the MCP does its own sign-in and role check, and this
 * endpoint does not look at X-1on1-Role, X-1on1-User or a full param. The routes (app/api/realty/agent-search/) are thin
 * wrappers over the handlers here.
 *
 * What an agent gets for a WhatsApp row: the allow-list below (sender name and phone, dates, the parsed fields, the notes
 * clipped, the firm, the floor and lot sizes in sq ft, the furnished code FF/FFE/SF/UF read from the post, and the place and region
 * the row's text names) and deskUrl, the desk page of the original message. Never the original text or the wording the furnished
 * code was read from, the group or group name, the chat id, the message ids, the explanation, status, priority or category. Ignored
 * and parked rows are never returned or counted. beds is "at least" for WhatsApp rows (SearchInput.bedsAtLeast); the owner's search
 * stays exact.
 *
 * The area is read through the CRM's place list when DESK_CONTROLLED_PLACES is on (search-places.ts): an area that names a place
 * matches the places inside it, and the reply's `place` ({name, kind, region}) says how it was read when the area named a place; without it the text was searched as typed. The
 * style, usage, features, furnished status, floor size and lot size filters are on the WhatsApp rows only: the external listings
 * are skipped for them (external.reason says so), and source=external with one of them is a 400.
 *
 * Supply also carries other agencies' listings from the external-sites market search (staffMarketSearch, the same call the
 * staff market page makes), when source is "external" or "all". Those rows are asked for on the first page only, after the
 * WhatsApp rows, and carry the listing agent's contact. The date filters (from, to) apply to them by their own date (hitDate:
 * last seen, else first seen); a hit with no date is kept and says dateKnown false.
 *
 * Nothing here is written, sent or logged. The token is compared in constant time and never echoed.
 */

export type Env = Record<string, string | undefined>;
export type AgentReply = { status: number; body: Record<string, unknown> };

export const AGENT_SEARCH_DEFAULT_LIMIT = 10;
export const AGENT_SEARCH_MAX_LIMIT = 50;
export const AGENT_NOTES_MAX = 280;
export const AGENT_SNAPSHOT_MAX_GROUPS = 100;

/**
 * The fields a WhatsApp row carries. Built by picking these keys, never by deleting others. furnishing (FF, FFE, SF or UF, from the
 * post's wording; never the wording itself), place and region (the CRM place the row's text names) are computed, not stored.
 */
export const AGENT_ROW_KEYS = [
  "id",
  "kind",
  "senderName",
  "senderPhone",
  "firstSentAt",
  "lastSentAt",
  "timesSeen",
  "area",
  "development",
  "price",
  "currency",
  "beds",
  "baths",
  "type",
  "listingType",
  "intent",
  "propertyClass",
  "notes",
  "firm",
  "floorSqftMin",
  "floorSqftMax",
  "lotSqftMin",
  "lotSqftMax",
  "furnishing",
  "place",
  "region",
] as const;

const COMPUTED_ROW_KEYS = ["furnishing", "place", "region"] as const;

/** A WhatsApp row as the agent sees it: the picked fields, the source, and the link to the original message in the desk. */
export type AgentRow = Pick<SearchRow, Exclude<(typeof AGENT_ROW_KEYS)[number], (typeof COMPUTED_ROW_KEYS)[number]>> & {
  furnishing: FurnishedCode | null;
  place: string | null;
  region: string | null;
  source: "whatsapp";
  deskUrl: string | null;
  /** Present (true) only when a size filter is asked and this row's size can't be compared. Absent otherwise. */
  size_unconfirmed?: true;
};

/** The reply's `place` key: how the area was read ({name, kind, region}), when it named a CRM place. Nothing otherwise. */
function placeKey(place: AreaPlace | null): { place?: AreaPlace } {
  return place ? { place } : {};
}

export type SnapshotGroup = {
  area: string;
  type: string | null;
  listingType: string | null;
  currency: string | null;
  count: number;
  minPrice: number | null;
  medianPrice: number | null;
  maxPrice: number | null;
};

/** The request parts the handlers read. Only the bearer header is passed in: nothing else of the request is touched. */
export type AgentRequest = { authorization: string | null; params: URLSearchParams };

/* ---------------- auth ---------------- */

/** Equal secrets, in constant time. Both sides are hashed first, so a different length is just a mismatch, never a throw. */
export function sameSecret(got: string, want: string): boolean {
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

/** `Authorization: Bearer <token>` against BOPS_MCP_TOKEN. A missing or blank env var never matches. */
export function bearerOk(authorization: string | null, env: Env): boolean {
  const want = (env.BOPS_MCP_TOKEN ?? "").trim();
  if (!want) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  return !!m && sameSecret(m[1], want);
}

const UNAUTHORIZED: AgentReply = { status: 401, body: { error: "Unauthorized." } };

/* ---------------- rows ---------------- */

function clipNotes(s: string | null): string | null {
  if (s == null) return null;
  return s.length > AGENT_NOTES_MAX ? `${s.slice(0, AGENT_NOTES_MAX - 1)}…` : s;
}

/**
 * The desk page of a WhatsApp record's original message: the existing per-post page (app/realty/posts/[messageId]), by the
 * same requestIdOf the Supply & Demand page links with. A record seen in several messages links to its first. Null when the
 * record has no message. Any signed-in staff user may open it (lib/gate.ts agentMayReach), and it shows no original text to them.
 */
export function deskPostUrl(base: string, messageIds: readonly string[]): string | null {
  const first = messageIds[0];
  return first ? `${base}/realty/posts/${requestIdOf(first)}` : null;
}

/**
 * The WhatsApp row: exactly AGENT_ROW_KEYS, the notes clipped, the furnished code, the place and region (null without a place list),
 * the source and deskUrl, and size_unconfirmed: true only when the row was flagged by a size filter. Never the text, the wording it
 * was read from, the group or the chat.
 */
export function agentRow(row: SearchRow, base: string, places: PlaceIndex | null = null): AgentRow {
  const out: Record<string, unknown> = {};
  for (const key of AGENT_ROW_KEYS) if (!(COMPUTED_ROW_KEYS as readonly string[]).includes(key)) out[key] = row[key as keyof SearchRow];
  out.notes = clipNotes(row.notes);
  const where = rowPlaceOf(places, row);
  return {
    ...out,
    ...(row.sizeUnconfirmed ? { size_unconfirmed: true as const } : {}),
    furnishing: furnishedCodeOf(row.notes, row.originalText),
    place: where.place,
    region: where.region,
    source: "whatsapp",
    deskUrl: deskPostUrl(base, row.messageIds),
  } as AgentRow;
}

/* ---------------- parameters ---------------- */

/** The people filters search by phone, name or group: not on this endpoint. Present and non-blank is a 400. */
function peopleFilter(params: URLSearchParams): string | null {
  for (const k of ["agent", "group"]) if (params.get(k)?.trim()) return k;
  return null;
}

function kindParam(params: URLSearchParams): Side | null {
  const raw = params.get("kind")?.trim() || "supply";
  return raw === "supply" || raw === "demand" ? raw : null;
}

function limitParam(params: URLSearchParams): number | null {
  const raw = params.get("limit")?.trim();
  if (!raw) return AGENT_SEARCH_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, AGENT_SEARCH_MAX_LIMIT);
}

const bad = (error: string): AgentReply => ({ status: 400, body: { error } });

/* ---------------- external listings (the market search) ---------------- */

export type ExternalStatus = "ok" | "not-configured" | "error" | "skipped";
export type ExternalSource = "whatsapp" | "external" | "all";
export const AGENT_PROPERTY_TYPES: readonly PropertyType[] = ["house", "apartment", "townhouse", "land", "commercial"];
const PRICE_TOLERANCE = 0.02;

/** A market hit in the supply row shape: the listing's own fields, the site and url, and the listing agent's contact. */
export type ExternalAgentRow = {
  id: string;
  kind: "supply";
  /** False when the hit has no usable date (neither last seen nor first seen): it is kept by the date filters, not dated. */
  dateKnown: boolean;
  area: string | null;
  development: null;
  price: number | null;
  currency: string | null;
  beds: number | null;
  baths: number | null;
  type: string | null;
  listingType: string | null;
  intent: null;
  propertyClass: string | null;
  notes: string | null;
  firstSentAt: string | null;
  lastSentAt: string | null;
  timesSeen: 1;
  firm: string | null;
  source: "external";
  site: string;
  url: string | null;
  photo: string | null;
  agent: string | null;
  agentPhone: string | null;
  agentWhatsapp: string | null;
  agentEmail: string | null;
  /** External listings have no desk page: there is no WhatsApp message to show. */
  deskUrl: null;
};

export type AlsoListedOn = { site: string; url: string | null };
/** A WhatsApp row on the page; alsoListedOn is set when an external listing matches it (mergeExternal). */
export type DeskRow = AgentRow & { alsoListedOn?: AlsoListedOn[] };

/** The fields two listings are compared on. */
export type ListingKey = { area: string | null; listingType: string | null; beds: number | null; price: number | null; currency: string | null };

/** The market hit as a supply row, with its title as the notes (clipped like the WhatsApp notes). */
export function externalRow(h: CoBrokeHit): ExternalAgentRow {
  return {
    id: `ext:${createHash("sha256").update(h.url ?? `${h.source}\n${h.title}`).digest("hex").slice(0, 16)}`,
    kind: "supply",
    dateKnown: hitDate(h) !== null,
    area: h.area,
    development: null,
    price: h.price,
    currency: h.currency,
    beds: h.beds,
    baths: h.baths,
    type: h.propertyClass,
    listingType: h.listingType,
    intent: null,
    propertyClass: h.propertyClass,
    notes: clipNotes(h.title),
    firstSentAt: h.firstSeen,
    lastSentAt: h.lastSeen,
    timesSeen: 1,
    firm: h.agency ?? null,
    source: "external",
    site: h.source,
    url: h.url,
    photo: h.photo,
    agent: h.agent ?? null,
    agentPhone: h.agentPhone ?? null,
    agentWhatsapp: h.agentWhatsapp ?? null,
    agentEmail: h.agentEmail ?? null,
    deskUrl: null,
  };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An external hit's date for the date filters: its last seen date, else its first seen date, as YYYY-MM-DD (the market's own
 * listing dates, which are calendar days, so they compare as AST days). Null when neither is a real date.
 */
export function hitDate(h: CoBrokeHit): string | null {
  for (const d of [h.lastSeen, h.firstSeen]) {
    if (d && YMD.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))) return d;
  }
  return null;
}

/**
 * Whether a hit's date is within [from, to], both inclusive (YYYY-MM-DD; an unset bound is open). A hit with no date is kept:
 * the filter can't rule it out, and the row says dateKnown false.
 */
export function inDateRange(date: string | null, from?: string, to?: string): boolean {
  if (date === null) return true;
  return (!from || date >= from) && (!to || date <= to);
}

/**
 * The market request for a supply search, or the reason there isn't one. Only the market's own filters are sent (area or
 * development, price, beds, type, listing type). `q` is not one of them, so it is applied to the hits here, and the date
 * filters are applied to the hits here too (inDateRange): the market has no date filter. Shortlet isn't on the market, and an
 * unknown type can't be asked for: those skip. With no area and no other market filter the market would be searched with
 * nothing, so that skips too.
 */
export function externalPlan(input: SearchInput): { criteria: DeskCriteria; words: string[] } | { skip: string } {
  if (input.listingType === "shortlet") return { skip: "Shortlet listings are not on the market search." };
  let propertyType: PropertyType | null = null;
  if (input.type) {
    propertyType = AGENT_PROPERTY_TYPES.find((t) => t === input.type!.toLowerCase()) ?? null;
    if (!propertyType) return { skip: "That property type is not on the market search." };
  }
  const area = (input.area || input.development || "").trim();
  const otherFilter = [input.minPrice, input.maxPrice, input.beds, input.type, input.listingType].some((v) => v !== undefined && v !== null);
  if (!area && !otherFilter) return { skip: "Give an area or a development (or a price, beds, type or listing type) to search external listings." };
  return {
    criteria: {
      area,
      nearby: false,
      listingType: input.listingType === "sale" || input.listingType === "rent" ? input.listingType : null,
      bedsMin: input.beds ?? null,
      bedsMax: null,
      priceMin: input.minPrice ?? null,
      priceMax: input.maxPrice ?? null,
      propertyType,
      currency: "any",
    },
    words: (input.q ?? "").toLowerCase().split(/\s+/).filter(Boolean),
  };
}

/** Every q word is in the hit's title or area, case-insensitively. */
export function matchesWords(h: CoBrokeHit, words: string[]): boolean {
  const hay = `${h.title} ${h.area ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

const lc = (s: string | null) => (s == null ? null : s.trim().toLowerCase() || null);

/**
 * The same listing, for dedupe: the same normalized area, listing type and beds (or both no beds), and a price within 2% in
 * the same currency. Either side without an area or a price is never the same. Site is not compared.
 */
export function sameListing(a: ListingKey, b: ListingKey): boolean {
  const areaA = a.area ? areaKey(a.area) : "";
  if (!areaA || areaA !== (b.area ? areaKey(b.area) : "")) return false;
  if (lc(a.listingType) !== lc(b.listingType)) return false;
  if ((a.beds ?? null) !== (b.beds ?? null)) return false;
  if (a.price == null || b.price == null) return false;
  if ((lc(a.currency) ?? "") !== (lc(b.currency) ?? "")) return false;
  return Math.abs(a.price - b.price) <= PRICE_TOLERANCE * Math.max(Math.abs(a.price), Math.abs(b.price));
}

/**
 * Drops the external hits the page already has. An external hit that matches a WhatsApp row on the page is dropped and
 * recorded on that row as alsoListedOn (site and url, once each). Among the external hits, the first of a match is kept:
 * the same url, or the same listing as sameListing. Pure: the inputs are not changed.
 */
export function mergeExternal<T extends ListingKey & { alsoListedOn?: AlsoListedOn[] }>(
  desk: T[],
  external: ExternalAgentRow[],
): { desk: T[]; external: ExternalAgentRow[] } {
  const out = desk.map((r) => ({ ...r }));
  const kept: ExternalAgentRow[] = [];
  for (const ext of external) {
    const match = out.find((d) => sameListing(d, ext));
    if (match) {
      const list = match.alsoListedOn ?? [];
      if (!list.some((x) => x.site === ext.site && x.url === ext.url)) match.alsoListedOn = [...list, { site: ext.site, url: ext.url }];
      continue;
    }
    if (kept.some((k) => (ext.url !== null && k.url === ext.url) || sameListing(k, ext))) continue;
    kept.push(ext);
  }
  return { desk: out, external: kept };
}

/**
 * What the search is asked through. market: the market search (the default is staffMarketSearch with this server's settings; tests
 * pass a fake). places: the CRM place list for the area and the rows (the default reads it with this server's settings; null when
 * the flag is off or the list can't be read).
 */
export type AgentDeps = { market?: (c: DeskCriteria) => Promise<DeskResult>; places?: () => Promise<PlaceIndex | null> };

function sourceParam(params: URLSearchParams): ExternalSource | null {
  const raw = params.get("source")?.trim() || "all";
  return raw === "whatsapp" || raw === "external" || raw === "all" ? raw : null;
}

export const WHATSAPP_ONLY_REASON = "These filters are only on the WhatsApp search.";

/**
 * Whether a search asks for something only the WhatsApp rows can answer: style, usage, features, furnished status, floor size or lot
 * size. The market listings have none of those, so the external search is skipped (and source=external is a 400).
 */
export function whatsappOnlyFilter(input: SearchInput): boolean {
  return !!(
    input.style ||
    input.usage ||
    input.features?.length ||
    input.furnishedStatus ||
    input.minSquareFeet != null ||
    input.maxSquareFeet != null ||
    input.minLotSize != null ||
    input.maxLotSize != null
  );
}

/** The market hits for this request, with the status the response reports. Never throws: a failure is a status, not an error. */
async function externalListings(input: SearchInput, offset: number, deps: AgentDeps, env: Env): Promise<{ status: ExternalStatus; reason?: string; hits: CoBrokeHit[] }> {
  if (offset > 0) return { status: "skipped", reason: "External listings are only on the first page.", hits: [] };
  if (whatsappOnlyFilter(input)) return { status: "skipped", reason: WHATSAPP_ONLY_REASON, hits: [] };
  const plan = externalPlan(input);
  if ("skip" in plan) return { status: "skipped", reason: plan.skip, hits: [] };
  const market = deps.market ?? ((c: DeskCriteria) => staffMarketSearch(c, { env }));
  let res: DeskResult;
  try {
    res = await market(plan.criteria);
  } catch {
    return { status: "error", reason: "The market search failed.", hits: [] };
  }
  if (res.status === "not-configured") return { status: "not-configured", reason: "The market search is not set up on this server.", hits: [] };
  if (res.status === "error") return { status: "error", reason: res.reason === "timeout" ? "The market search timed out." : "The market search is unavailable.", hits: [] };
  const worded = plan.words.length ? res.listings.filter((h) => matchesWords(h, plan.words)) : res.listings;
  const hits = worded.filter((h) => inDateRange(hitDate(h), input.from, input.to));
  return { status: "ok", reason: res.failed > 0 ? "Some area searches failed; the listings shown may be incomplete." : undefined, hits };
}

/* ---------------- GET /api/realty/agent-search ---------------- */

/**
 * source: whatsapp (the WhatsApp rows only), external (market listings only) or all (default). Only supply has external
 * listings: kind=demand with source=external is a 400, and demand ignores them. external and totals are in the reply for
 * supply unless source=whatsapp. total stays the WhatsApp total, for paging. from and to filter the WhatsApp rows and the
 * external hits (by their own date, undated hits kept). A `full` param is ignored, as are the
 * X-1on1-Role and X-1on1-User headers: every signed-in staff user gets the same rows.
 */
export async function agentSearch(req: AgentRequest, root: string, env: Env, deps: AgentDeps = {}): Promise<AgentReply> {
  if (!bearerOk(req.authorization, env)) return UNAUTHORIZED;
  const { params } = req;
  const base = publicBaseUrl(env);

  const kind = kindParam(params);
  if (!kind) return bad("kind must be supply or demand.");
  if (peopleFilter(params)) return bad("The agent and group filters are not available on this search.");
  const limit = limitParam(params);
  if (limit == null) return bad("limit must be a whole number.");
  const source = sourceParam(params);
  if (!source) return bad("source must be whatsapp, external or all.");
  if (kind === "demand" && source === "external") return bad("External listings are supply only: use kind=supply.");

  // searchInputFrom reads the shared filters (and validates them); limit, offset and the flags are set here, so the
  // endpoint's own caps (and the default) apply. A copy, so the request's params are left as they came.
  const shared = new URLSearchParams(params);
  for (const k of ["kind", "limit", "agent", "group", "full", "source"]) shared.delete(k);
  let input: SearchInput;
  try {
    input = searchInputFrom(shared);
  } catch (e) {
    if (e instanceof SearchInputError) return bad(e.message);
    throw e;
  }
  const offset = input.offset ?? 0;
  if (source === "external" && whatsappOnlyFilter(input)) return bad(WHATSAPP_ONLY_REASON);
  // The area is read through the CRM's place list (null: the old text). beds is "at least" here (WhatsApp rows and the market
  // alike); the owner's search keeps it exact.
  const places = await (deps.places ?? (() => placeIndexFor(env)))();
  const { result, place } = withSearchStore(root, (store) => {
    const read = readAreaFilter(store, { ...input, kind }, places);
    return { result: store.search({ ...read.input, kind, limit, offset, excludeStatus: true, bedsAtLeast: true }), place: read.place };
  });
  const desk: DeskRow[] = source === "external" ? [] : result.rows.map((r) => agentRow(r, base, places));
  // How the area was read, when it named a place. Absent when the text was searched as typed (no place list, or no place named).
  const placeReply = placeKey(place);

  if (kind !== "supply" || source === "whatsapp") {
    return { status: 200, body: { kind, total: result.total, limit, offset, rows: desk, ...placeReply } };
  }

  const ext = await externalListings(input, offset, deps, env);
  const merged = mergeExternal(desk, ext.hits.map(externalRow));
  const extRows = merged.external.slice(0, Math.max(0, limit - merged.desk.length));
  const external: Record<string, unknown> = { status: ext.status, returned: extRows.length };
  if (ext.reason) external.reason = ext.reason;
  return {
    status: 200,
    body: {
      kind,
      total: result.total,
      limit,
      offset,
      rows: [...merged.desk, ...extRows],
      totals: { whatsapp: result.total, external: merged.external.length },
      external,
      ...placeReply,
    },
  };
}

/* ---------------- GET /api/realty/agent-search/snapshot ---------------- */

/**
 * Aggregates rows into market groups: by area, type, listing type and currency. Rows with no area are left out, as are rows
 * the caller has already dropped (ignored, parked). Prices come only from rows that have one; count counts every row in
 * the group. Largest count first, then a fixed order, so the same data always gives the same list.
 */
export function snapshotGroups(
  rows: { area: string | null; type: string | null; listingType: string | null; currency: string | null; price: number | null }[],
  limit = AGENT_SNAPSHOT_MAX_GROUPS,
): SnapshotGroup[] {
  const groups = new Map<string, { area: string; type: string | null; listingType: string | null; currency: string | null; count: number; prices: number[] }>();
  for (const r of rows) {
    const area = r.area?.trim();
    if (!area) continue;
    const type = r.type ?? null;
    const listingType = r.listingType ?? null;
    const currency = r.currency ?? null;
    const key = JSON.stringify([area, type, listingType, currency]);
    let g = groups.get(key);
    if (!g) {
      g = { area, type, listingType, currency, count: 0, prices: [] };
      groups.set(key, g);
    }
    g.count++;
    if (r.price != null && Number.isFinite(r.price)) g.prices.push(r.price);
  }
  const out = [...groups.values()].map((g): SnapshotGroup => {
    const prices = g.prices.sort((a, b) => a - b);
    const n = prices.length;
    const medianPrice = n === 0 ? null : n % 2 === 1 ? prices[(n - 1) / 2] : (prices[n / 2 - 1] + prices[n / 2]) / 2;
    return {
      area: g.area,
      type: g.type,
      listingType: g.listingType,
      currency: g.currency,
      count: g.count,
      minPrice: n ? prices[0] : null,
      medianPrice,
      maxPrice: n ? prices[n - 1] : null,
    };
  });
  const cmp = (a: string | null, b: string | null) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0);
  out.sort((a, b) => b.count - a.count || cmp(a.area, b.area) || cmp(a.type, b.type) || cmp(a.listingType, b.listingType) || cmp(a.currency, b.currency));
  return out.slice(0, limit);
}

/**
 * The market counts by area. The area is read through `places` (the CRM place list, from placeIndexFor; the route reads it, so
 * this stays synchronous): an area that names a place counts every area inside it, and the reply then says how it was read (place).
 */
export function agentSnapshot(req: AgentRequest, root: string, env: Env, places: PlaceIndex | null = null): AgentReply {
  if (!bearerOk(req.authorization, env)) return UNAUTHORIZED;
  const { params } = req;

  const kind = kindParam(params);
  if (!kind) return bad("kind must be supply or demand.");
  if (peopleFilter(params)) return bad("The agent and group filters are not available on this search.");

  // The same date and listing-type rules as the search (searchInputFrom), on the three filters this endpoint takes.
  const shared = new URLSearchParams();
  for (const k of ["from", "to", "listingType", "area"]) {
    const v = params.get(k);
    if (v !== null) shared.set(k, v);
  }
  if (params.get("listingType")?.trim() && parseListingType(params.get("listingType")) == null) return bad("listingType must be sale, rent or shortlet.");
  let input: SearchInput;
  try {
    input = searchInputFrom(shared);
  } catch (e) {
    if (e instanceof SearchInputError) return bad(e.message);
    throw e;
  }
  const { rows, place } = withSearchStore(root, (store) => {
    const read = readAreaFilter(store, { kind, area: input.area, listingType: input.listingType, from: input.from, to: input.to }, places);
    const r = store.snapshotRows({
      kind,
      area: read.input.area,
      areaValues: read.input.areaValues,
      listingType: input.listingType,
      from: input.from,
      to: input.to,
    });
    return { rows: r, place: read.place };
  });
  return { status: 200, body: { kind, groups: snapshotGroups(rows), ...placeKey(place) } };
}
