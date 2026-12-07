import { AREAS, developmentOf, findAreas, findDevelopments, isCentralAreaGroup, namesPlace } from "../extract.ts";
import { knowledgeOf, type AreaKnowledgeIndex } from "./area-knowledge.ts";
import { parseRegion } from "./areas.ts";
import type { LiveRequest } from "./live-match.ts";
import { isRentOnlySpace } from "./rent-only-space.ts";
import { moneyLabel } from "./market-search.ts";
import type { MatchItem } from "./recommendations.ts";
import type { PostCategory } from "./periskope.ts";
import { taughtPlaceOf } from "./taught-areas.ts";
import { placeSnippets } from "./place-guess.ts";
import type { Listing } from "./source.ts";

/**
 * Weekend observation mode: classify stored posts as supply or demand, record price ranges, note
 * unknown place names, and flag only a very strong CRM match as an alert. Never sends a reply or DM.
 */

export type ObserveSet = "supply" | "demand";

export function setOf(category: PostCategory): ObserveSet | null {
  if (category === "buyer_request" || category === "rental_request") return "demand";
  if (category === "listing_for_sale" || category === "listing_for_rent" || category === "cobroke") return "supply";
  return null;
}

export function developmentNameOf(area: string | null | undefined): string | null {
  return developmentOf(area)?.name ?? null;
}

export type PriceRangeRow = {
  area: string;
  development: string | null;
  beds: number | null;
  listingType: "sale" | "rent";
  currency: string;
  side: ObserveSet;
  min: number;
  max: number;
  count: number;
  updatedAt: string;
};

export function priceKey(r: Pick<PriceRangeRow, "area" | "development" | "beds" | "listingType" | "currency" | "side">): string {
  return [r.side, r.listingType, r.currency, r.area, r.development ?? "", r.beds ?? ""].join("|");
}

export function foldPrice(existing: PriceRangeRow | null, price: number, at: string, base: Omit<PriceRangeRow, "min" | "max" | "count" | "updatedAt">): PriceRangeRow {
  if (!existing) return { ...base, min: price, max: price, count: 1, updatedAt: at };
  return { ...existing, min: Math.min(existing.min, price), max: Math.max(existing.max, price), count: existing.count + 1, updatedAt: at };
}

export type UnknownPlace = { name: string; count: number; firstSeenAt: string; lastSeenAt: string };

const areaLookup = new Set(
  [...AREAS, ...AREAS.map((a) => a.replace(/\./g, ""))].map((a) => a.toLowerCase()),
);

function alreadyKnown(name: string): boolean {
  const k = name.replace(/[–—]/g, "-").trim().replace(/\s+/g, " ").toLowerCase();
  if (areaLookup.has(k) || developmentOf(name)) return true;
  return false;
}

/** A place name the matcher already reads: a gazetteer area or development, a region or the Central group, a taught place (or its alias), or a knowledge place. */
export function knownPlaceName(name: string, index: AreaKnowledgeIndex | null | undefined): boolean {
  return alreadyKnown(name) || !!parseRegion(name) || isCentralAreaGroup(name) || !!knowledgeOf(index, name) || !!taughtPlaceOf(index?.taught, name);
}

/**
 * Place-like names in a post that the matcher doesn't know: the snippets placeSnippets reads (after in/at/near/around/for, or
 * opening a clause), minus the known ones and the junk. Never returns message text beyond these short names.
 */
export function unknownPlaceHints(text: string): string[] {
  const known = new Set([...findAreas(text), ...findDevelopments(text).map((d) => d.name)].map((s) => s.toLowerCase()));
  return placeSnippets(text).filter((name) => !known.has(name.toLowerCase()) && !alreadyKnown(name));
}

const areaTextKey = (s: string) => s.replace(/[–—]/g, "-").trim().replace(/\s+/g, " ").toLowerCase();
/** Same named development, or the same area — not a neighbour, and not Glencoe-for-West-Hills. A longer place's name is not this one (Goodwood Gardens is not Goodwood). */
export function isVeryStrongPlace(requestArea: string, l: Pick<Listing, "area" | "title">): boolean {
  const d = developmentOf(requestArea);
  const hay = `${l.area ?? ""} ${l.title ?? ""}`;
  if (d) return namesPlace(hay, d.name) || d.aliases.some((a) => namesPlace(hay, a));
  const areaK = areaTextKey(l.area ?? "");
  return areaK === areaTextKey(requestArea) || namesPlace(hay, requestArea);
}

/**
 * The very strong band, kept at 20% either way. It is its own constant, not the desk's PRICE_BAND (30%), so widening the
 * matching band does not widen what counts as very strong.
 */
const VERY_STRONG_PRICE_BAND = 0.2;

/**
 * A very strong CRM match: same development or area, sale vs rent, same currency, price inside the
 * 20% band (VERY_STRONG_PRICE_BAND), and exact beds. Neighbours (including Glencoe next to West Hills) are not enough.
 * A plaza or mall space (isRentOnlySpace) is never a very strong match for a sale ask.
 */
export function veryStrongOurListings(r: LiveRequest, listings: readonly Listing[]): MatchItem[] {
  if (!r.intent || !r.area || r.beds == null) return [];
  const type = r.intent === "rent" ? "rent" : "sale";
  const top = r.priceMax ?? r.priceMin;
  const bottom = r.priceMin ?? r.priceMax;
  if (top == null || bottom == null) return [];
  const hi = top * (1 + VERY_STRONG_PRICE_BAND);
  const lo = bottom * (1 - VERY_STRONG_PRICE_BAND);
  const currency = r.currency ?? "TTD";
  const budget = top;
  const hits = listings.filter(
    (l) =>
      l.status === "active" &&
      l.listingType === type &&
      !(type === "sale" && isRentOnlySpace(l)) &&
      l.price > 0 &&
      l.currency === currency &&
      l.price >= lo &&
      l.price <= hi &&
      l.beds === r.beds &&
      isVeryStrongPlace(r.area!, l),
  );
  hits.sort((a, b) => Math.abs(a.price - budget) - Math.abs(b.price - budget));
  return hits.map((l) => ({
    title: l.title || "1on1 Realtors listing",
    url: /^https?:\/\//i.test(l.url) ? l.url : null,
    area: l.area || null,
    price: l.price ? moneyLabel(l.price, l.currency) : null,
    beds: l.beds || null,
    source: "1on1 Realtors",
    reason: `very strong: ${l.area || r.area}, exact ${l.beds} bed, ${moneyLabel(l.price, l.currency)} in band`,
    holder: l.agentId > 0 ? l.agentId : null,
  }));
}

export type StrongAlert = {
  at: string;
  messageId: string;
  chatId: string;
  groupName: string | null;
  requestArea: string;
  requestBeds: number | null;
  requestBudget: number | null;
  currency: string | null;
  listingType: "sale" | "rent";
  listingTitle: string;
  listingArea: string | null;
  listingPrice: string | null;
  listingBeds: number | null;
  listingUrl: string | null;
  reason: string;
};
