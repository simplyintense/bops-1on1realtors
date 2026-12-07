import { developmentOf, findAreas, findBudget, findInterest, findPhones, normalizePhone } from "../extract.ts";
import { findSizes, type Size } from "./size.ts";
import type { Currency, Inquiry, ListingType } from "./engine.ts";
import { runtimeEnv, type Env } from "./env.ts";
import { applyKnownTerms, type KnownTerm } from "./knowledge.ts";
import type { RecordListingType } from "./knowledge.ts";
import { propertyKindFromCrm } from "./taxonomy.ts";
import { childMessageId, splitRequestParts } from "./split-requests.ts";

/**
 * Periskope WhatsApp group intake: decisions only, no I/O. Periskope posts each group message to us as
 * a signed webhook. Bops never replies to WhatsApp and never calls Periskope. Staff post the group's
 * notice by hand. realty/node/periskope-intake.ts checks the signature, reads the store and carries out
 * what decide() says.
 *
 *   buyer request ("client looking for 2 bed rental in Westmoorings, under 8k") → Inquiry for LeadFlow.receive
 *     and a kind=request item for market-ingest
 *   co-broke listing ("3 bed townhouse Maraval TT$1.2M co-broke 50/50")       → a kind=listing item for market-ingest
 *   anything else                                                             → dropped; its id is kept so it isn't parsed twice
 *
 * Kept: the structured facts (budget, area, type, beds, rental or sale), the posting agent's business
 * name when the text names a firm, and the agent's own number (sender_phone). Never the body, and never
 * a name or phone found in the body. A group is accepted only once an admin's OK is recorded and either
 * staff have recorded a posted notice or the owner has waived the notice (noticeWaivedAt), and the
 * record is still active (consentAllows). An opted-out sender is dropped before
 * the body is read. Deny by default: a message passes the allowlist only from a group named in
 * PERISKOPE_ALLOWED_GROUPS, whose chat id is in PERISKOPE_ALLOWED_CHAT_IDS, or that the poller watches
 * (the pinned and roster groups, realty/node/periskope-groups.ts), and never from a chat in
 * PERISKOPE_DENY_CHAT_IDS (allowlistCheck); anything else is dropped before consent, classification or storage.
 *
 * Market-ingest (Builder, HOSTING.md on tt-market-search): POST one item at a time. Listing and request
 * items do not carry a consent field; the group is allowlisted separately with kind=group. The adapter
 * is in this file (postMarketItem); it stays off unless ONEON1_MARKET_WRITE_URL and
 * ONEON1_MARKET_INGEST_TOKEN are both set. Network errors are left on the outbox for a later flush,
 * never retried inline. Staff area aliases use the same adapter (kind "alias", aliasItem; area-store.ts).
 */

export const DAY_MS = 86_400_000;
export const GROUP_SUFFIX = "@g.us";
export const DEFAULT_REQUEST_RETENTION_DAYS = 60;
export const DEFAULT_LISTING_RETENTION_DAYS = 90;

export type Kind = "buyer_request" | "cobroke_listing" | "other";

export type Facts = {
  area: string | null;
  /** The least beds named (the one figure, or the low end of a range). */
  beds: number | null;
  /** The most beds of a range ("2 or 3 bed" is 2 and 3). null for a single figure. */
  bedsMax?: number | null;
  baths: number | null;
  /** The first kind of place named (townhouse, house, land...). */
  type: string | null;
  budget: { min: number | null; max: number; currency: Currency; monthly: boolean } | null;
  intent: "buy" | "rent" | null;
  /** From a taught term: shortlet is kept on the stored post, separate from long-term rent. */
  listingType?: RecordListingType | null;
  /** The floor area the text states, in canonical sq ft (size.ts). A request reads a single figure as a minimum. */
  floor?: Size | null;
  /** The lot size the text states, in canonical sq ft (size.ts). A bare acres, hectares or perches figure is a lot. */
  lot?: Size | null;
};

/** How a stored post is categorised for the desk and a backfill report. A listing may also be cobroke. */
export type PostCategory = "buyer_request" | "rental_request" | "listing_for_sale" | "listing_for_rent" | "cobroke" | "other";

export type Interpretation = { kind: Kind; facts: Facts; firm: string | null };

export type GroupConsent = {
  chatId: string;
  groupName: string | null;
  noticePostedAt: string | null;
  /** Owner decision that no group notice is required. Not a posted notice, and never implied by noticePostedAt. */
  noticeWaivedAt?: string | null;
  noticeWaivedBy?: string | null;
  adminOkBy: string | null;
  adminOkAt: string | null;
  /** False means staff revoked it. Missing is treated as true (an older record). */
  active?: boolean;
};

/** One listing or buyer request for POST /functions/v1/market-ingest. `group` is the WhatsApp chat_id. */
export type MarketSourceItem = {
  kind: "listing" | "request";
  sourceMessageId: string;
  source: "whatsapp";
  group: string;
  agency: string;
  agencyPhone?: string;
  seenAt: string;
  title?: string;
  price?: number;
  priceMin?: number;
  priceMax?: number;
  currency: "TTD" | "USD";
  area: string;
  beds?: number;
  baths?: number;
  listingType: "sale" | "rent";
  propertyType?: string;
  notes?: string;
  /**
   * Floor area and lot size in canonical sq ft (size.ts). Kept on the local outbox row only: market-ingest has no size fields yet,
   * so postMarketItem leaves these four out of the body it sends (MARKET_SIZE_KEYS).
   */
  floorSqftMin?: number;
  floorSqftMax?: number;
  lotSqftMin?: number;
  lotSqftMax?: number;
};

/** The size keys of a MarketSourceItem: stored on the outbox, never sent. */
export const MARKET_SIZE_KEYS = ["floorSqftMin", "floorSqftMax", "lotSqftMin", "lotSqftMax"] as const;

export type MarketOptOutItem = { kind: "optout"; senderHash?: string; group?: string };

/** Register or revoke a group on market-ingest. Revoke with active: false, not adminOkAt: null. */
export type MarketGroupItem = {
  kind: "group";
  group: string;
  name?: string;
  noticePostedAt?: string;
  adminOkAt?: string;
  adminOkBy?: string;
  active: boolean;
};

/** A staff area alias: the alias maps to the canonical area name. */
export type MarketAliasItem = { kind: "alias"; alias: string; canonical: string };

export type MarketIngestItem = MarketSourceItem | MarketOptOutItem | MarketGroupItem | MarketAliasItem;

export type DropReason = "empty-allowlist" | "dm" | "denied" | "other-group" | "no-name";

export type Decision =
  | { action: "ignore"; reason: string }
  | { action: "drop"; reason: DropReason }
  | { action: "other"; messageId: string; phone: string; post: PostRecord }
  | { action: "buyer_request"; messageId: string; chatId: string; phone: string; facts: Facts; inquiry: Inquiry; item: MarketSourceItem | null; post: PostRecord }
  | { action: "cobroke_listing"; messageId: string; phone: string; item: MarketSourceItem | null; post: PostRecord }
  /**
   * One post that holds several clients' requests (split-requests.ts): each part is its own buyer request with its own id (childMessageId).
   * `seen` is per part (already stored); `parentSeen` is the parent message's own seen mark. The parent itself is never stored as a post.
   */
  | { action: "split_requests"; messageId: string; phone: string; sentAt: string; parentSeen: boolean; parts: SplitPart[] };

export type SplitPart = { messageId: string; seen: boolean; decision: Extract<Decision, { action: "buyer_request" }> };

/** A stored post: structured facts only, never the message body. */
export type PostRecord = {
  messageId: string;
  chatId: string;
  sentAt: string;
  category: PostCategory;
  cobroke: boolean;
  senderPhone: string;
  senderName: string | null;
  firm: string | null;
  area: string | null;
  price: number | null;
  currency: string | null;
  beds: number | null;
  /** The most beds of a range (beds is the least); absent or null for a single figure. */
  bedsMax?: number | null;
  baths: number | null;
  /** Floor area and lot size the text states, in canonical sq ft (size.ts). A single figure is the min; "up to" is the max alone. Absent or null: none stated. */
  floorSqftMin?: number | null;
  floorSqftMax?: number | null;
  lotSqftMin?: number | null;
  lotSqftMax?: number | null;
  type: string | null;
  listingType: "sale" | "rent" | "shortlet" | null;
  intent: "buy" | "rent" | null;
  propertyClass: string | null;
  notes: string | null;
  /** The original message text. Owners may read it in Bops; never log it, and never show it on an agent's desk. */
  originalText: string | null;
  /** The WhatsApp group name, when known. Used to tag a backfill row; not a secret. */
  groupName?: string | null;
  /** supply = a property on offer; demand = someone looking. Unset for chatter. */
  set?: "supply" | "demand" | null;
  /** Canonical development name when the area is a named development. */
  development?: string | null;
  mediaUrls?: string[];
  /** Stored photos for a listing, relative to the periskope root (media/<aa>/<sha256>.webp); see listing-photos.ts. */
  mediaFiles?: string[];
  /** The dHash of each stored photo, in the same order as mediaFiles. */
  mediaHashes?: string[];
  /** Set only on a child of a split multi-request post: which part of how many this request is (split-requests.ts). */
  splitOf?: { index: number; count: number };
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/* ---------------- The webhook envelope and message.created ---------------- */

/** The envelope's event type, or null if it isn't an object with one. */
export function envelopeOf(payload: unknown): { eventType: string; data: unknown } | null {
  if (!isObj(payload)) return null;
  const eventType = str(payload.event_type);
  return eventType ? { eventType, data: payload.data } : null;
}

export type ParsedMessage = {
  messageId: string;
  chatId: string;
  /** sender_phone as Periskope sends it, e.g. "18685550201@c.us". */
  sender: string;
  /** The posting agent's display name, when the payload has one. Never taken from the body. */
  senderName: string | null;
  /** The group's name from the payload (chat_name, or chat.chat_name); null if the payload has none. */
  chatName: string | null;
  body: string;
  fromMe: boolean;
  /** A non-empty body, including a media caption. */
  hasText: boolean;
  /** A plain text chat message: message_type "chat", a non-empty body, and no media at all. */
  textOnly: boolean;
  /** http(s) media URLs on the message, if any. */
  mediaUrls: string[];
  /** The message's own timestamp, when the payload has a valid one. */
  sentAt: string | null;
};

/** The fields of message.created's data that this intake reads, or null if a required one is missing or mistyped. */
export function parseMessage(data: unknown): ParsedMessage | null {
  if (!isObj(data)) return null;
  const messageId = str(data.message_id);
  const chatId = str(data.chat_id);
  const sender = str(data.sender_phone);
  if (!messageId || !chatId || !sender) return null;
  const chat: Obj = isObj(data.chat) ? data.chat : {};
  const chatName = str(data.chat_name) ?? str(chat.chat_name);
  // Without a clear from_me we can't tell whether it's ours, so the message is ignored.
  if (typeof data.from_me !== "boolean") return null;
  const body = typeof data.body === "string" ? data.body : "";
  const hasMedia = data.has_media;
  const mediaUrls = mediaUrlsOf(data);
  const hasText = body.trim() !== "";
  const textOnly =
    data.message_type === "chat" && hasText && (hasMedia === undefined || hasMedia === null || hasMedia === false) && (data.media === undefined || data.media === null) && mediaUrls.length === 0;
  const senderName = str(data.contact_name) ?? str(data.sender_name) ?? str(data.author_name) ?? (isObj(data.sender) ? str(data.sender.name) : null);
  return { messageId, chatId, sender, senderName, chatName, body, fromMe: data.from_me, hasText, textOnly, mediaUrls, sentAt: timestampOf(data.timestamp ?? data.created_at) };
}

/** http(s) URLs on a Periskope media object, list, or path/url field. */
export function mediaUrlsOf(data: Obj): string[] {
  const urls: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && /^https?:\/\//i.test(v.trim())) urls.push(v.trim());
    else if (isObj(v)) {
      add(v.path);
      add(v.url);
    } else if (Array.isArray(v)) v.forEach(add);
  };
  add(data.media);
  add(data.media_urls);
  return [...new Set(urls)];
}

function timestampOf(raw: unknown): string | null {
  if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) return new Date(raw).toISOString();
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

export const isGroupChat = (chatId: string) => chatId.endsWith(GROUP_SUFFIX);

/** WhatsApp ids that carry a phone number. Others (e.g. "@lid" linked-device ids, "@g.us" groups) are not phones. */
const PHONE_JID = /@(c\.us|s\.whatsapp\.net)$/i;
/** E.164 allows at most 15 digits; 8 is the shortest real international number we accept. */
const E164_MIN = 8;
const E164_MAX = 15;

/**
 * The number in a WhatsApp id ("18685550201@c.us") or a typed number, as +1868…; null if it isn't a phone. A phone
 * WhatsApp id is always the full international number without "+", so one of 8 to 15 digits that the typed-number
 * rules don't cover (e.g. a UK "447700900123@c.us") is read as +<digits>. T&T forms keep the typed-number rules.
 */
export function phoneOf(raw: string): string | null {
  const t = raw.trim();
  const at = t.indexOf("@");
  const id = (at >= 0 ? t.slice(0, at) : t).trim();
  if (at >= 0 && !PHONE_JID.test(t)) return null;
  const typed = normalizePhone(id);
  if (typed) return typed;
  if (at >= 0 && /^\d+$/.test(id) && id.length >= E164_MIN && id.length <= E164_MAX && !id.startsWith("0")) return `+${id}`;
  return null;
}

/** True if the text is or contains a phone number. Used to keep adminOkBy a name or role only. */
export function containsPhoneNumber(text: string): boolean {
  const t = text.trim();
  return !t ? false : findPhones(t).length > 0 || normalizePhone(t) !== null;
}

/* ---------------- Consent, allowlist, opt-outs ---------------- */

/** PERISKOPE_ALLOWED_CHATS: an optional extra restriction. Empty or unset means no extra restriction. */
export function allowedChatsFromEnv(env: Env = runtimeEnv()): string[] {
  return (env.PERISKOPE_ALLOWED_CHATS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** PERISKOPE_ALLOWED_GROUPS (exact group names) and PERISKOPE_ALLOWED_CHAT_IDS (exact chat ids), each separated by "|". */
export function allowlistFromEnv(env: Env = runtimeEnv()): { names: string[]; chatIds: string[] } {
  const list = (raw: string | undefined) =>
    (raw ?? "")
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
  return { names: list(env.PERISKOPE_ALLOWED_GROUPS), chatIds: list(env.PERISKOPE_ALLOWED_CHAT_IDS) };
}

/** PERISKOPE_DENY_CHAT_IDS: exact `@g.us` chat ids, `|`-separated. A denied chat is never accepted or polled, even if listed elsewhere. */
export function denyChatIdsFromEnv(env: Env = runtimeEnv()): string[] {
  return (env.PERISKOPE_DENY_CHAT_IDS ?? "")
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Deny by default. Null if the message may go on; else why it is dropped. A direct message is always
 * dropped. A denied chat id is dropped even when it is listed elsewhere (deny always wins). A group passes
 * if its chat id is in the env allowlist, or is in `watched` (the groups the poller watches: pinned plus
 * roster, see realty/node/periskope-groups.ts), or if its name is listed exactly. With names only and no
 * name in the payload, it can't be confirmed, so it is dropped.
 */
export function allowlistCheck(chatId: string, chatName: string | null, env: Env = runtimeEnv(), watched: readonly string[] = []): DropReason | null {
  const { names, chatIds } = allowlistFromEnv(env);
  if (!names.length && !chatIds.length && !watched.length) return "empty-allowlist";
  if (!isGroupChat(chatId)) return "dm";
  if (denyChatIdsFromEnv(env).includes(chatId)) return "denied";
  if (chatIds.includes(chatId) || watched.includes(chatId)) return null;
  if (!names.length) return "other-group";
  if (!chatName) return "no-name";
  return names.includes(chatName) ? null : "other-group";
}

/**
 * A group's messages are accepted only with a consent record that has adminOkAt and either a posted
 * notice (noticePostedAt) or an owner waiver (noticeWaivedAt), and has not been revoked
 * (active !== false). With PERISKOPE_ALLOWED_CHATS set, the chat must also be on that list. No record:
 * refused, never accepted.
 */
export function consentAllows(consent: GroupConsent | null | undefined, chatId: string, env: Env = runtimeEnv()): boolean {
  if (!consent || consent.chatId !== chatId || !isGroupChat(chatId)) return false;
  if (consent.active === false) return false;
  if (!consent.adminOkAt) return false;
  if (!consent.noticePostedAt && !consent.noticeWaivedAt) return false;
  const extra = allowedChatsFromEnv(env);
  return extra.length === 0 || extra.includes(chatId);
}

export const consentIsComplete = (c: GroupConsent) => Boolean(c.adminOkAt && (c.noticePostedAt || c.noticeWaivedAt));

/** Opted-out numbers compare normalized: "+1 868 555 0201", "18685550201@c.us" and "868-555-0201" are one sender. */
export function isOptedOut(optedOut: readonly string[], sender: string): boolean {
  const who = phoneOf(sender);
  return who !== null && optedOut.some((p) => phoneOf(p) === who);
}

/* ---------------- Retention ---------------- */

/** PERISKOPE_REQUEST_RETENTION_DAYS (default 60) and PERISKOPE_LISTING_RETENTION_DAYS (default 90). Whole days, 1 to 3650. */
export function retentionFromEnv(env: Env = runtimeEnv()): { requestDays: number; listingDays: number } {
  return {
    requestDays: daysFrom(env.PERISKOPE_REQUEST_RETENTION_DAYS, DEFAULT_REQUEST_RETENTION_DAYS),
    listingDays: daysFrom(env.PERISKOPE_LISTING_RETENTION_DAYS, DEFAULT_LISTING_RETENTION_DAYS),
  };
}

function daysFrom(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : fallback;
}

/** The rows older than `days` (strictly), by their timestamp: `when` picks it (default receivedAt). */
export function recordsDueForPurge<T>(rows: readonly T[], now: Date, days: number, when: (row: T) => string = (r) => (r as { receivedAt: string }).receivedAt): T[] {
  const cutoff = now.getTime() - days * DAY_MS;
  return rows.filter((r) => Date.parse(when(r)) < cutoff);
}

/* ---------------- Classification ---------------- */

// Demand: someone wants something. "looking", "looking for", "seeking", "searching", "searching for",
// "in search for/of", "in the market", "anyone have", "wanted", "ISO", "need", "needs" and "client needs"
// are the strong ones: they win over a supply word ("anyone have a house for sale in...").
const DEMAND = /\b(looking(?:\s+for)?|seeking|search(?:ing)?\s+for|in search (?:of|for)|in the market|anyone (?:have|has|got)|wanted|ISO|client\s+needs?|needs?|wants? (?:a|an))\b/i;
const ANY_UNITS = /\bany\b[\s\S]{0,80}?\bunits?\s+for\s+(?:rent|sale)\b/i;
const STRONG_DEMAND = /\b(looking(?:\s+for)?|seeking|search(?:ing)?\s+for|in search (?:of|for)|in the market|anyone (?:have|has|got)|wanted|ISO|client\s+needs?|needs?)\b/i;
// A buyer's ask in the words of a search: a search heading ("Sale Search:"), a wanted tag (WTB), a request to be sent units
// ("Pls send all units"), "client/buyer looking", or a question about what is available ("Any ground floor units for sale?").
// These are asks even though they name a listing type ("for sale"), so they win over the supply words.
const ASK = /\b(?:(?:sale|rent|buy|buyer|client|tenant)\s+search\b|search\s*:|wtb\b|(?:pls|please)\s+send\b[^.\n]{0,60}\b(?:units?|listings?|options?|properties|houses?|apartments?|flats?|photos?|pictures?|details)\b|(?:client|buyer|tenant)\s+(?:is\s+)?looking\b|(?:any(?:one)?|do you have|have you got|got any)\b[^?\n]{0,120}\?)/i;
// Supply: a property is on offer.
const SUPPLY = /\b(co-?broke|50\/50|just listed|for sale|available)\b/i;

/** Seller/listing merchandising: these posts are supply even if marketing copy also says "seeking". */
const LISTING_PHRASES = /new\s+to\s+the\s+market|exclusive\s+listing|for\s+rent\s+or\s+sale|for\s+sale\s+or\s+rent|asking\s*(?:price)?\s*(?:[:$]|(?:tt|us)\$)|asking\s+\$|property\s+features|\bhoa\s*(?:fees?|dues|:)|(?:^|\n)\s*\W*pricing\s*:?\s*(?:\n|$)/i;
/**
 * A headline on one line: "FOR SALE |", "TOWNHOUSES FOR SALE – …", "BRAND NEW APARTMENTS FOR RENT - …", "FOR SALE Maraval".
 * Checked only when the text does not open as a request (DEMAND_OPENING), so a request's mid-sentence "for sale" is not an ad.
 */
const HEADLINE_LISTING = /^[\s\p{Extended_Pictographic}\uFE0F*•·]{0,12}(?:brand\s+new\s+)?(?:(?:[\p{L}\d'’&,.-]+\s+){0,4}?for\s+(?:sale|rent)[\s*_~]*(?:[|–—-]|$)|(?:(?:townhouse|apartment|house|penthouse|villa|unit|condo)s?\s+)?for\s+(?:sale|rent)\b|(?:townhouse|apartment|house|penthouse|unit)\s+for\b)/iu;
const DEMAND_OPENING = /^(?:still\s+)?(?:looking(?:\s+for)?|seeking|search(?:ing)?\s+for|in search (?:of|for)|anyone (?:have|has|got)|client\s+needs?|needs?\s+(?:a|an)|wanted)\b/i;

function hasPriceCue(body: string): boolean {
  return !!findBudget(body) || /(?:\$|TT\$|US\$)\s*[\d,]+|\b(?:asking|price)\s*:\s*\$?\s*[\d,]+/i.test(body);
}

/** A word: no letter or digit on either side, so "iso" is the word and not part of "isolated". Unicode-aware. */
const word = (pattern: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "iu");
const NEED_AT_START = /^[^\p{L}\p{N}]*(?:needs?|needed)(?![\p{L}\p{N}])/iu;
const NEED_BEFORE = new RegExp(`(?<![\\p{L}\\p{N}])(?:needs?|needed)\\s+(?:an?|to|one|two|three|\\d+|urgent(?:ly)?)(?![\\p{L}\\p{N}])`, "iu");
const ASKING = "(?:looking|seeking|searching|in\\s+need|in\\s+search)";
/**
 * Words that make a post a request: a search, a wanted tag, a budget, a request to be sent something, a
 * first-person or client ask ("I am looking", "client is seeking"), an urgent need, "in search of", or a
 * line that opens with looking/seeking/searching. A bare mid-sentence "seeking" or "looking for" is not one.
 */
const REQUEST_GUARD: readonly RegExp[] = [
  ASK,
  ANY_UNITS,
  word("search(?:ing)?|wanted|requirements?|wtb|iso|budget|kindly\\s+send|please\\s+send|pls\\s+send|pm\\s+me|dm\\s+me|send\\s+me|share\\s+(?:any|available)|if\\s+you\\s+(?:have|know)|anyone\\s+(?:have|has|got|know|with|who)|do\\s+you\\s+have|have\\s+you\\s+got"),
  word(`(?:i\\s*am|i['’]m|we\\s+are|we['’]re|am|is|are)\\s+(?:urgently\\s+)?${ASKING}`),
  word(`(?:client|buyer|tenant|customer|family|couple|company|diplomat)s?\\s+(?:is|are)\\s+(?:urgently\\s+)?(?:looking|seeking|searching|needs?|wants?|requires?)`),
  word("(?:urgently|desperately)\\s+(?:looking|seeking|needs?)"),
  NEED_AT_START,
  NEED_BEFORE,
  word("in\\s+search\\s+(?:of|for)"),
  /(?:^|\n)[^\p{L}\p{N}\n]*(?:(?:urgent(?:ly)?|asap|please|pls)\s+)*(?:looking|seeking|searching)(?![\p{L}\p{N}])/iu,
];

/** Offer phrases that name a sale or rent with no price needed: "just listed", "my client has a". */
const OFFER_PHRASE = word("just\\s+listed|newly\\s+listed|new\\s+listings?|now\\s+available|available\\s+for\\s+(?:rent|sale|lease)|my\\s+client\\s+has\\s+(?:an?|the|\\d+)|listing:");
const FOR_RENT_OR_SALE = /\bfor\s+(?:rent|sale|lease)\b/i;
/** A headline: up to 3 words, then rental(s), then a | – — : separator ("EXECUTIVE RENTAL |"). */
const RENTAL_HEADLINE = /^[^\p{L}\d]*(?:[\p{L}\d'’&.,/-]+\s+){0,3}rentals?\s*[|–—:]/iu;
/** A feature line: opens with a bullet, a check mark or an emoji, and has letters in it. */
const FEATURE_LINE = /^(?:[•▪▫✔✅✓*-]|\p{Extended_Pictographic})/u;

/**
 * True when the text offers a property (for sale or rent), not a request for one. A request's words win: when
 * REQUEST_GUARD matches anywhere, the answer is false. Otherwise it is true for any of: "for rent/sale/lease" with a
 * price; a rental headline in the first two lines with a price; an offer phrase ("just listed", "my client has a");
 * or a price with at least three feature lines (bullets, check marks or emoji).
 */
export function offerSignals(body: string): boolean {
  if (REQUEST_GUARD.some((re) => re.test(body))) return false;
  const price = hasPriceCue(body);
  if (price && FOR_RENT_OR_SALE.test(body)) return true;
  const lines = body.split(/\n/).map((l) => l.trim()).filter(Boolean);
  if (price && lines.slice(0, 2).some((l) => RENTAL_HEADLINE.test(l))) return true;
  if (OFFER_PHRASE.test(body)) return true;
  return price && lines.filter((l) => FEATURE_LINE.test(l) && /\p{L}/u.test(l)).length >= 3;
}

/** True when the text is a property ad (listing signals or a priced headline), not a buyer/rental request. */
export function listingSignals(body: string): boolean {
  if (LISTING_PHRASES.test(body)) return true;
  if (!hasPriceCue(body)) return false;
  const lines = body.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const open = lines.slice(0, 2).join(" ");
  if (DEMAND_OPENING.test(open)) return false;
  return lines.slice(0, 6).some((l) => HEADLINE_LISTING.test(l));
}

const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MONTH_INDEX = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// A nightly rate or a night count: "per night", "a night", "nightly", "any night", "10 nights".
const NIGHTLY = /\b(?:per|a|each|\/)\s?nights?\b|\bnightly\b|\bany\s+nights?\b|\b\d+[\s-]nights?\b/i;
// A date span within a month or across two: "Dec 20-28th", "December 13th–23rd", "Dec 28 to Jan 4".
const DATE_SPAN = new RegExp(String.raw`\b(${MONTHS})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:-|–|—|to|until)\s*(?:(${MONTHS})\.?\s+)?(\d{1,2})(?:st|nd|rd|th)?\b`, "gi");
const SHORT_STAY_DAYS = 31;
const NIGHTLY_SERVICE = /\bnightly\s+(?:security|patrols?|guards?|watchm[ae]n)\b/gi;
const SOLD_POST = /\bfor\s+sale\b|\binvest(?:ment|ors?)\b|\bpotential\s+earnings?\b|\bsold\s+(?:with|as|fully|furnished)\b/i;
const SALE_DATES = /\b(?:for sale|buy|buying|purchase|open house|viewings?)\b/i;

/** True when the text asks for or offers a stay by the night, or names a date span of a month or less ("Dec 20-28th"). */
export function readsAsShortStay(raw: string): boolean {
  // "Nightly security" is a service, and a sale post that quotes nightly earnings is a listing, not a stay.
  const text = raw.replace(NIGHTLY_SERVICE, " ");
  if (SOLD_POST.test(text)) return false;
  if (NIGHTLY.test(text)) return true;
  // A date span in a sale post is an open house or a closing date, not a stay.
  if (SALE_DATES.test(text)) return false;
  for (const m of text.matchAll(DATE_SPAN)) {
    const from = MONTH_INDEX.indexOf(m[1].slice(0, 3).toLowerCase());
    const to = MONTH_INDEX.indexOf((m[3] ?? m[1]).slice(0, 3).toLowerCase());
    const days = (Date.UTC(2001, to, Number(m[4])) - Date.UTC(2001, from, Number(m[2]))) / 86_400_000;
    const span = days < 0 ? days + 365 : days;
    if (span >= 1 && span <= SHORT_STAY_DAYS) return true;
  }
  return false;
}

/** The structured facts in a message. Each one is what the text says, plus any taught term that fills a gap. */
export function factsOf(body: string, terms: readonly KnownTerm[] = []): Facts {
  const interest = findInterest(body);
  const budget = findBudget(body);
  const place = applyKnownTerms({ area: findAreas(body)[0] ?? null, development: null, type: interest.types[0] ?? null, listingType: null }, body, terms);
  // A stay by the night or for a few days is a short let, whatever a taught term says about sale or rent. Its small dollar figure is a nightly rate (findBudget drops anything under 1,000), never a sale budget.
  if (readsAsShortStay(body)) place.listingType = "shortlet";
  // A kind the post names with different figures is null (findSizes): a size is filed only when the text says one.
  const sizes = findSizes(body, { type: place.type });
  return {
    area: place.area ?? place.development,
    beds: interest.bedrooms,
    bedsMax: interest.bedroomsMax,
    baths: bathsOf(body),
    type: place.type,
    budget: budget ? { min: budget.min, max: budget.max, currency: budget.currency, monthly: budget.period === "month" } : null,
    listingType: place.listingType === "shortlet" ? "shortlet" : place.listingType === "sale" || place.listingType === "rent" ? place.listingType : null,
    intent: interest.intent ?? (place.listingType === "rent" || place.listingType === "shortlet" ? "rent" : place.listingType === "sale" ? "buy" : null),
    floor: sizes.floor,
    lot: sizes.lot,
  };
}

/** The four stored size fields of a Facts (only those that are set, so a record without a size has none of the keys). */
export function sizeFieldsOf(f: Pick<Facts, "floor" | "lot">): Pick<PostRecord, "floorSqftMin" | "floorSqftMax" | "lotSqftMin" | "lotSqftMax"> {
  const out: Pick<PostRecord, "floorSqftMin" | "floorSqftMax" | "lotSqftMin" | "lotSqftMax"> = {};
  if (f.floor?.min != null) out.floorSqftMin = f.floor.min;
  if (f.floor?.max != null) out.floorSqftMax = f.floor.max;
  if (f.lot?.min != null) out.lotSqftMin = f.lot.min;
  if (f.lot?.max != null) out.lotSqftMax = f.lot.max;
  return out;
}

/**
 * A reparse keeps a size that is already stored: floor and lot are each filled only when the stored record has neither end, and a
 * stored figure is never replaced (so a reparse can't change what an earlier read, or an owner's correction, put there).
 */
export function keepStoredSizes(stored: PostRecord, next: PostRecord): PostRecord {
  const has = (a?: number | null, b?: number | null) => a != null || b != null;
  const out: PostRecord = { ...next };
  if (has(stored.floorSqftMin, stored.floorSqftMax)) {
    out.floorSqftMin = stored.floorSqftMin ?? null;
    out.floorSqftMax = stored.floorSqftMax ?? null;
  }
  if (has(stored.lotSqftMin, stored.lotSqftMax)) {
    out.lotSqftMin = stored.lotSqftMin ?? null;
    out.lotSqftMax = stored.lotSqftMax ?? null;
  }
  return out;
}

const BATHS = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:bath|bathroom)s?\b/i;
const BATH_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** The first bathroom count named in the text, or null. */
export function bathsOf(body: string): number | null {
  const m = BATHS.exec(body);
  if (!m) return null;
  const n = BATH_WORDS[m[1].toLowerCase()] ?? Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const COBROKE = /\b(co-?broke|50\/50)\b/i;

/** The report category for an interpretation. cobroke is true only when the text itself said co-broke or 50/50. */
export function categoryOf(i: Interpretation, body: string): { category: PostCategory; cobroke: boolean } {
  const cobroke = COBROKE.test(body);
  if (i.kind === "buyer_request") {
    const rent = i.facts.intent === "rent" || listingTypeOf(i.facts) === "rent";
    return { category: rent ? "rental_request" : "buyer_request", cobroke: false };
  }
  if (i.kind === "cobroke_listing") {
    const lt = listingTypeOf(i.facts);
    if (lt === "rent") return { category: "listing_for_rent", cobroke };
    if (lt === "sale") return { category: "listing_for_sale", cobroke };
    return { category: "cobroke", cobroke: true };
  }
  return { category: "other", cobroke: false };
}

// A firm name: capitalised words then Realty, Realtors, Properties, Real Estate or Homes.
const FIRM = /\b((?:[A-Z][\w&'’.-]*\s){0,3}[A-Z][\w&'’.-]*)\s+(Realty|Realtors|Properties|Real Estate|Homes)\b/;
const NOT_FIRM = new Set(["Call", "Contact", "Client", "Looking", "For", "Just", "Our", "We", "New", "Co", "Cobroke", "Co-broke", "Sale", "Rent", "Listed", "Available", "Buyer", "Lead", "Need", "Needs", "Want", "Wants", "Seeking", "Searching", "The", "A", "An", "Hi", "Hello"]);

/** The posting agency's business name, if the text names one ("Sam Realty"); else null. Never a private person's name. */
export function firmOf(body: string): string | null {
  const m = FIRM.exec(body);
  if (!m) return null;
  const words = m[1].split(/\s+/).filter((w) => !NOT_FIRM.has(w));
  const name = [...words, m[2]].join(" ");
  return words.length && name.length <= 60 ? name : null;
}

const hasListingFacts = (f: Facts) => !!(f.area || f.beds || f.type || f.budget);

/**
 * buyer_request: demand words plus a fact (area, beds, type, budget or rental/sale intent).
 * cobroke_listing: supply words plus a fact (area, beds, type or budget).
 * Both demand and supply words: demand wins when a strong demand phrase is there; otherwise supply.
 * Listing signals (NEW TO THE MARKET, EXCLUSIVE LISTING, FOR SALE –, FOR RENT OR SALE, asking $,
 * or a priced headline-style property ad) are supply, even if the copy also says "seeking".
 * Anything else is other.
 */
export function interpret(body: string, terms: readonly KnownTerm[] = []): Interpretation {
  const facts = factsOf(body, terms);
  const listed = listingSignals(body);
  const ask = ASK.test(body);
  const demand = DEMAND.test(body) || ANY_UNITS.test(body) || ask;
  const supply = listed || SUPPLY.test(body);
  const read = listed ? "supply" : demand && (!supply || STRONG_DEMAND.test(body) || ANY_UNITS.test(body) || ask) ? "demand" : supply ? "supply" : null;
  // An offer that only reads as a request because its copy says "seeking" or "looking for" is supply. It only moves a post OUT of demand: a post that read as neither stays as it was.
  const side = read === "demand" && offerSignals(body) ? "supply" : read;
  let kind: Kind = "other";
  if (side === "demand" && (hasListingFacts(facts) || facts.intent)) kind = "buyer_request";
  if (side === "supply" && hasListingFacts(facts)) kind = "cobroke_listing";
  return { kind, facts, firm: kind === "other" ? null : firmOf(body) };
}

/**
 * Whether a stored post reads as a buyer's ask, whichever side it was filed under (the search store's supply rows can hold
 * older misfiled asks). The same words interpret() reads as demand; a post that reads as a listing is never an ask.
 */
export function readsAsBuyerAsk(text: string): boolean {
  if (listingSignals(text) || offerSignals(text)) return false;
  return ASK.test(text) || DEMAND.test(text) || ANY_UNITS.test(text);
}

/** sale / rent from what the text said, or from the size of a price when it didn't say (sales here are large). */
export function listingTypeOf(f: Facts): ListingType | null {
  if (f.intent === "rent" || f.budget?.monthly) return "rent";
  if (f.intent === "buy") return "sale";
  if (f.budget && f.budget.max >= 100_000) return "sale";
  if (f.budget && f.budget.max < 20_000) return "rent";
  return null;
}

/** What a buyer wants, in our own words, built only from the structured facts (never the original text). */
export function buyerBrief(f: Facts): string {
  const head = [f.beds ? `${f.beds} bed` : null, f.type, f.intent === "rent" ? "rental" : f.intent === "buy" ? "to buy" : null].filter(Boolean).join(" ");
  const where = f.area ? ` in ${f.area}` : "";
  const money = f.budget ? `, budget up to ${f.budget.currency === "TTD" ? "TT$" : "US$"}${f.budget.max}${f.budget.monthly ? " a month" : ""}` : "";
  return `${head || "Buyer request"}${where}${money}`;
}

/** A co-broke listing, in our own words, from the structured facts only. */
export function listingBrief(f: Facts): string {
  const head = [f.beds ? `${f.beds} bed` : null, f.type ?? "listing"].filter(Boolean).join(" ");
  const where = f.area ? ` in ${f.area}` : "";
  const money = f.budget ? `, ${f.budget.currency === "TTD" ? "TT$" : "US$"}${f.budget.max}` : "";
  return `${head}${where}${money}`.trim();
}

/* ---------------- Builders ---------------- */

/** The Inquiry for LeadFlow.receive. Name: the firm, else "Co-broke agent". Phone: the posting agent's number. */
export function toInquiry(messageId: string, phone: string, i: Interpretation): Inquiry {
  const f = i.facts;
  const listingType = listingTypeOf(f);
  return {
    ref: messageId,
    source: "periskope-group",
    name: i.firm ?? "Co-broke agent",
    phone,
    email: null,
    listingId: null,
    listingType,
    area: f.area,
    budget: f.budget ? { max: f.budget.max, currency: f.budget.currency } : null,
    beds: f.beds,
    message: buyerBrief(f),
    channel: "whatsapp",
    propertyKind: propertyKindFromCrm(listingType === "rent" ? "rent" : listingType === "sale" ? "sale" : null, f.type),
  };
}

/**
 * A listing or request body for market-ingest. `group` is the chat_id, the same value used on kind=group.
 * Null when area or listing type is missing (the ingest API requires both). Never includes a consent field.
 */
export function toMarketSourceItem(args: {
  kind: "listing" | "request";
  messageId: string;
  phone: string;
  chatId: string;
  seenAt: string;
  interpretation: Interpretation;
}): MarketSourceItem | null {
  const f = args.interpretation.facts;
  const listingType = listingTypeOf(f);
  if (!f.area || !listingType) return null;
  const item: MarketSourceItem = {
    kind: args.kind,
    sourceMessageId: args.messageId,
    source: "whatsapp",
    group: args.chatId,
    agency: args.interpretation.firm ?? "Co-broke agent",
    agencyPhone: args.phone,
    seenAt: args.seenAt,
    currency: f.budget?.currency ?? "TTD",
    area: f.area,
    listingType,
    notes: args.kind === "request" ? buyerBrief(f) : listingBrief(f),
    title: [f.beds ? `${f.beds} bed` : null, f.type ?? (listingType === "rent" ? "rental" : "listing"), `in ${f.area}`].filter(Boolean).join(" "),
  };
  if (f.beds != null) item.beds = f.beds;
  if (f.baths != null) item.baths = f.baths;
  if (f.type) item.propertyType = f.type;
  if (f.floor?.min != null) item.floorSqftMin = f.floor.min;
  if (f.floor?.max != null) item.floorSqftMax = f.floor.max;
  if (f.lot?.min != null) item.lotSqftMin = f.lot.min;
  if (f.lot?.max != null) item.lotSqftMax = f.lot.max;
  if (args.kind === "listing" && f.budget) item.price = f.budget.max;
  if (args.kind === "request" && f.budget) {
    item.priceMax = f.budget.max;
    if (f.budget.min != null) item.priceMin = f.budget.min;
  }
  return item;
}

/** kind=group for market-ingest. Revoke by setting the record's active to false (not by clearing adminOkAt). */
export function toMarketGroupItem(consent: GroupConsent): MarketGroupItem {
  const item: MarketGroupItem = { kind: "group", group: consent.chatId, active: consent.active !== false };
  if (consent.groupName) item.name = consent.groupName;
  if (consent.noticePostedAt) item.noticePostedAt = consent.noticePostedAt;
  if (consent.adminOkAt) item.adminOkAt = consent.adminOkAt;
  if (consent.adminOkBy) item.adminOkBy = consent.adminOkBy;
  return item;
}

/* ---------------- The decision ---------------- */

/**
 * What to do with one webhook payload. Checks run in this order, and the body is read only after the
 * sender's opt-out check: envelope → event type → message fields → from_me → allowlist → sender number
 * → opt-out → consent (and the optional PERISKOPE_ALLOWED_CHATS) → has text (including a media caption) → split (several requests,
 * a new parent only) → already seen → classify.
 */
export type DecideInput = {
  payload: unknown;
  at: Date;
  env?: Env;
  optedOut: readonly string[];
  consentOf: (chatId: string) => GroupConsent | null;
  seen: (messageId: string) => boolean;
  /** Taught terms (the knowledge store). Empty: the built-in gazetteer only. */
  terms?: readonly KnownTerm[];
  /** The chat ids the poller watches (pinned plus roster, minus deny): accepted like the env allowlist. */
  watched?: readonly string[];
  /** True when this message id is already stored as a post. A stored parent is never split. Unset: nothing counts as stored. */
  stored?: (messageId: string) => boolean;
};

export function decide(input: DecideInput): Decision {
  const env = input.env ?? runtimeEnv();
  const e = envelopeOf(input.payload);
  if (!e) return { action: "ignore", reason: "not an event" };
  if (e.eventType !== "message.created") return { action: "ignore", reason: `${e.eventType} isn't handled` };
  const m = parseMessage(e.data);
  if (!m) return { action: "ignore", reason: "message fields missing or wrong" };
  if (m.fromMe) return { action: "ignore", reason: "sent by us" };
  const dropped = allowlistCheck(m.chatId, m.chatName, env, input.watched);
  if (dropped) return { action: "drop", reason: dropped };
  const phone = phoneOf(m.sender);
  if (!phone) return { action: "ignore", reason: "no usable sender number" };
  if (isOptedOut(input.optedOut, phone)) return { action: "ignore", reason: "sender opted out" };
  const consent = input.consentOf(m.chatId);
  if (!consent || !consentAllows(consent, m.chatId, env)) return { action: "ignore", reason: "group not accepted (no notice and admin OK)" };
  if (!m.hasText) return { action: "ignore", reason: "not a text message" };
  const sentAt = m.sentAt ?? input.at.toISOString();
  const parentSeen = input.seen(m.messageId);
  const split = splitDecisionOf(m, phone, sentAt, parentSeen, input);
  if (split) return split;
  if (parentSeen) return { action: "ignore", reason: "already seen" };
  return decisionFor(m, phone, sentAt, interpret(m.body, input.terms));
}

/** The Decision for one read message: other, buyer_request or cobroke_listing, with its stored post and market item. */
function decisionFor(m: ParsedMessage, phone: string, sentAt: string, i: Interpretation): Decision {
  const itemArgs = { messageId: m.messageId, phone, chatId: m.chatId, seenAt: sentAt, interpretation: i };
  const post = postRecordOf({ message: m, phone, interpretation: i, sentAt });
  if (i.kind === "other") return { action: "other", messageId: m.messageId, phone, post };
  if (i.kind === "buyer_request") {
    return { action: "buyer_request", messageId: m.messageId, chatId: m.chatId, phone, facts: i.facts, inquiry: toInquiry(m.messageId, phone, i), item: toMarketSourceItem({ kind: "request", ...itemArgs }), post };
  }
  return { action: "cobroke_listing", messageId: m.messageId, phone, item: toMarketSourceItem({ kind: "listing", ...itemArgs }), post };
}

/**
 * The split of a post that holds several requests, or null when it is not split. A stored parent is never split, so an old post stays as
 * it was (this is also the cheap fast path for a parent already seen and stored). Otherwise it splits when the text splits
 * (splitRequestParts) and either the parent is new, or it was seen and its first part is seen too (a re-delivery of a split parent, which
 * is handled again without changing anything). Every part must classify as a buyer request on its own; if one does not, the whole post
 * falls back to the ordinary path.
 */
function splitDecisionOf(m: ParsedMessage, phone: string, sentAt: string, parentSeen: boolean, input: DecideInput): Decision | null {
  if (input.stored?.(m.messageId)) return null;
  const parts = splitRequestParts(m.body, (t) => interpret(t, input.terms), listingSignals);
  if (!parts) return null;
  if (parentSeen && !input.seen(childMessageId(m.messageId, 1))) return null;
  const firm = firmOf(m.body);
  const built: SplitPart[] = [];
  for (const part of parts) {
    const messageId = childMessageId(m.messageId, part.index);
    const child: ParsedMessage = { ...m, messageId, body: part.text };
    const reading = interpret(part.text, input.terms);
    const d = decisionFor(child, phone, sentAt, { ...reading, firm: reading.firm ?? firm });
    if (d.action !== "buyer_request") return null;
    const decision: SplitPart["decision"] = { ...d, post: { ...d.post, splitOf: { index: part.index, count: parts.length } } };
    built.push({ messageId, seen: input.seen(messageId), decision });
  }
  return { action: "split_requests", messageId: m.messageId, phone, sentAt, parentSeen, parts: built };
}

/** Structured post fields from a parsed message, plus the original text for owners. Listing media URLs are kept; others are dropped. Never log originalText. */
export function postRecordOf(args: { message: ParsedMessage; phone: string; interpretation: Interpretation; sentAt: string }): PostRecord {
  const { message: m, phone, interpretation: i, sentAt } = args;
  const { category, cobroke } = categoryOf(i, m.body);
  const f = i.facts;
  const listingType = f.listingType === "shortlet" ? "shortlet" : listingTypeOf(f);
  const listing = category === "listing_for_sale" || category === "listing_for_rent" || category === "cobroke";
  const rec: PostRecord = {
    messageId: m.messageId,
    chatId: m.chatId,
    sentAt,
    category,
    cobroke,
    senderPhone: phone,
    senderName: m.senderName,
    firm: i.firm,
    area: f.area,
    price: f.budget?.max ?? null,
    currency: f.budget?.currency ?? null,
    beds: f.beds,
    bedsMax: f.bedsMax ?? null,
    baths: f.baths,
    type: f.type,
    listingType,
    intent: f.intent,
    propertyClass: propertyKindFromCrm(listingType === "rent" ? "rent" : listingType === "sale" ? "sale" : null, f.type),
    notes: i.kind === "buyer_request" ? buyerBrief(f) : i.kind === "cobroke_listing" ? listingBrief(f) : null,
    originalText: m.body.trim() || null,
    groupName: m.chatName,
    set: category === "buyer_request" || category === "rental_request" ? "demand" : category === "listing_for_sale" || category === "listing_for_rent" || category === "cobroke" ? "supply" : null,
    development: developmentOf(f.area)?.name ?? null,
    ...sizeFieldsOf(f),
  };
  if (listing && m.mediaUrls.length) rec.mediaUrls = m.mediaUrls;
  return rec;
}

/** Re-run interpret on a stored post's original text, keeping identity, sender and media. */
export function reparsePost(p: PostRecord, terms: readonly KnownTerm[] = []): PostRecord {
  const body = p.originalText?.trim();
  if (!body) return p;
  const interpretation = interpret(body, terms);
  const next = postRecordOf({
    message: {
      messageId: p.messageId,
      chatId: p.chatId,
      sender: p.senderPhone,
      senderName: p.senderName,
      chatName: p.groupName ?? null,
      body,
      fromMe: false,
      hasText: true,
      textOnly: !((p.mediaUrls?.length ?? 0) + (p.mediaFiles?.length ?? 0)),
      mediaUrls: p.mediaUrls ?? [],
      sentAt: p.sentAt,
    },
    phone: p.senderPhone,
    interpretation,
    sentAt: p.sentAt,
  });
  // A child of a split post keeps its part number and its firm (the parent's firm, when the part text names none) when it is reparsed (search-store rebuild, reclassify).
  const split = p.splitOf ? { splitOf: p.splitOf, firm: next.firm ?? p.firm } : {};
  return keepStoredSizes(p, { ...next, mediaFiles: p.mediaFiles, mediaUrls: p.mediaUrls ?? next.mediaUrls, groupName: p.groupName ?? next.groupName, ...split });
}

/**
 * Force a stored post onto supply or demand. Used when the classifier got the side wrong and an
 * owner override should stick through a later reparse or rebuild. Reversible: drop the override
 * and reproject to go back. Facts stay; only the side, category, and a matching brief change.
 * A listing with no sale/rent type is treated as a sale (priced homes); a request with no type
 * stays a buyer request.
 */
export function applyKindOverride(post: PostRecord, side: "supply" | "demand"): PostRecord {
  const listingType =
    post.listingType === "sale" || post.listingType === "rent" || post.listingType === "shortlet"
      ? post.listingType
      : side === "supply" && post.price != null && post.price < 20_000
        ? "rent"
        : side === "supply"
          ? "sale"
          : post.listingType;
  const category =
    side === "supply"
      ? listingType === "rent" || listingType === "shortlet"
        ? "listing_for_rent" as const
        : "listing_for_sale" as const
      : listingType === "rent" || listingType === "shortlet"
        ? "rental_request" as const
        : "buyer_request" as const;
  const facts = {
    area: post.area,
    beds: post.beds,
    baths: post.baths,
    type: post.type,
    budget: post.price != null ? { min: null, max: post.price, currency: (post.currency === "USD" ? "USD" : "TTD") as "USD" | "TTD", monthly: listingType === "rent" || listingType === "shortlet" } : null,
    intent: (post.intent === "rent" || post.intent === "buy" ? post.intent : listingType === "rent" || listingType === "shortlet" ? "rent" as const : listingType === "sale" ? "buy" as const : null),
    listingType,
  };
  return {
    ...post,
    set: side,
    category,
    listingType,
    intent: facts.intent,
    notes: side === "demand" ? buyerBrief(facts) : listingBrief(facts),
  };
}

/** A staff correction of a stored post, kept under the store root so a rebuild honours it. */
export type KindOverride = {
  messageId: string;
  set?: "supply" | "demand" | null;
  area?: string | null;
  development?: string | null;
  type?: string | null;
  listingType?: "sale" | "rent" | "shortlet" | null;
  /** A per-post price and currency (a teacher's reading of a bare budget, e.g. "Budget 2.7"). Applies to this post only. */
  price?: number | null;
  currency?: "TTD" | "USD" | null;
  status?: "ignored" | "parked" | null;
  priority?: "low" | null;
  by?: string | null;
  at?: string;
  /**
   * Why staff set the override. Not a lead stores a FEEDBACK_REASONS id. Older rows keep the fixed line "Not a lead", and
   * "Not a listing" is the queue's ignore. Matching reads the status, not this text.
   */
  reason?: string | null;
  /** A short note with a Not a lead reason. Optional, except when the reason is Other. Matching does not read it. */
  note?: string | null;
};

/** Apply a stored override: optional side flip, then any field tags (area, type, shortlet, etc.). */
export function applyRecordOverride(post: PostRecord, over: KindOverride): PostRecord {
  let next = over.set === "supply" || over.set === "demand" ? applyKindOverride(post, over.set) : post;
  if (over.area != null) next = { ...next, area: over.area };
  if (over.development != null) next = { ...next, development: over.development };
  if (over.type != null) next = { ...next, type: over.type };
  if (over.listingType === "sale" || over.listingType === "rent" || over.listingType === "shortlet") {
    next = { ...next, listingType: over.listingType };
  }
  if (over.price != null && over.price > 0) next = { ...next, price: over.price, currency: over.currency ?? next.currency ?? "TTD" };
  return next;
}

/** A photo/text ask with no property facts: "does anyone have this house as a listing?" — ignore, don't queue. */
export function looksLikeEmptyListingAsk(text: string, f: { area?: string | null; development?: string | null; type?: string | null; beds?: number | null; price?: number | null }): boolean {
  if (f.area || f.development || f.type || f.beds != null || f.price != null) return false;
  return /\b(?:does\s+anyone\s+have\s+this(?:\s+house)?(?:\s+as\s+a\s+listing)?|anyone\s+have\s+this(?:\s+house)?\s+as\s+a\s+listing)\b/i.test(text);
}

/* ---------------- Staff inputs ---------------- */


/** A staff opt-out request: { senderPhone }. The number is normalized, so any common spelling works. */
export function parseOptOut(body: unknown): { ok: true; phone: string } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "send a JSON object with senderPhone" };
  const raw = str(body.senderPhone);
  const phone = raw ? phoneOf(raw) : null;
  return phone ? { ok: true, phone } : { ok: false, error: "senderPhone isn't a phone number" };
}

export type ConsentPatch = { chatId: string } & Partial<Pick<GroupConsent, "groupName" | "noticePostedAt" | "noticeWaivedAt" | "noticeWaivedBy" | "adminOkBy" | "adminOkAt" | "active">>;

/**
 * A partial consent update. Omitted fields stay as they are; null clears one (except active, which is
 * a boolean). Timestamps must be dates (stored as ISO). chatId must be a group (ends in @g.us).
 * adminOkBy is a business name or role, never a phone number. Revoke by setting active: false.
 */
export function parseConsentPatch(body: unknown): { ok: true; patch: ConsentPatch } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "send a JSON object with chatId" };
  const chatId = str(body.chatId);
  if (!chatId || !isGroupChat(chatId)) return { ok: false, error: "chatId must be a WhatsApp group id (ends in @g.us)" };
  const patch: ConsentPatch = { chatId };
  for (const k of ["groupName", "adminOkBy", "noticeWaivedBy"] as const) {
    const v = body[k];
    if (v === undefined) continue;
    if (v === null) patch[k] = null;
    else if (typeof v === "string" && v.trim().length <= 200) {
      const value = v.trim() || null;
      if ((k === "adminOkBy" || k === "noticeWaivedBy") && value && containsPhoneNumber(value)) return { ok: false, error: `${k} must be a name or role, not a phone number` };
      patch[k] = value;
    } else return { ok: false, error: `${k} must be text or null` };
  }
  for (const k of ["noticePostedAt", "noticeWaivedAt", "adminOkAt"] as const) {
    const v = body[k];
    if (v === undefined) continue;
    if (v === null) patch[k] = null;
    else if (typeof v === "string" && Number.isFinite(Date.parse(v))) patch[k] = new Date(v).toISOString();
    else return { ok: false, error: `${k} must be a date or null` };
  }
  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") return { ok: false, error: "active must be true or false" };
    patch.active = body.active;
  }
  return { ok: true, patch };
}

/* ---------------- Market-ingest adapter (off unless URL and token are both set) ---------------- */

/** The body for a staff alias on market-ingest. The one place that builds it: change the shape here. */
export function aliasItem(alias: string, canonical: string): MarketAliasItem {
  return { kind: "alias", alias, canonical };
}

export type MarketWriteConfig = { url: string; token: string };

export type MarketWriteResult =
  | { ok: true; kind: "source"; id: number; deduped: boolean }
  | { ok: true; kind: "group"; group: string; active: boolean; adminOk: boolean }
  | { ok: true; kind: "optout" }
  | { ok: true; kind: "alias" }
  | { ok: false; retry: false; error: "not_allowlisted" | "opted_out" | "invalid" | "http"; status: number }
  | { ok: false; retry: true; error: "network" };

/** Both ONEON1_MARKET_WRITE_URL and ONEON1_MARKET_INGEST_TOKEN, or null (dry-run, records only). */
export function marketWriteConfigFromEnv(env: Env = runtimeEnv()): MarketWriteConfig | null {
  const url = (env.ONEON1_MARKET_WRITE_URL ?? "").trim();
  const token = (env.ONEON1_MARKET_INGEST_TOKEN ?? "").trim();
  if (!url || !token) return null;
  return { url, token };
}

/**
 * POST one item. One attempt only: a 403 not_allowlisted or opted_out is not retried; a network (or 5xx)
 * failure is left for the outbox to retry later. The token is sent in Authorization and never logged.
 */
/** The item as market-ingest takes it: the local-only size keys dropped. */
export function withoutSizes(item: MarketIngestItem): MarketIngestItem {
  if (item.kind !== "listing" && item.kind !== "request") return item;
  const copy: MarketSourceItem = { ...item };
  for (const k of MARKET_SIZE_KEYS) delete copy[k];
  return copy;
}

export async function postMarketItem(cfg: MarketWriteConfig, item: MarketIngestItem, fetcher: typeof fetch = fetch): Promise<MarketWriteResult> {
  let response: Response;
  try {
    response = await fetcher(cfg.url, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(withoutSizes(item)),
    });
  } catch {
    return { ok: false, retry: true, error: "network" };
  }
  let body: unknown = null;
  try {
    body = JSON.parse(await response.text());
  } catch {
    body = null;
  }
  if (response.ok) {
    if (item.kind === "group") {
      const g = (isObj(body) ? body : {}) as { group?: unknown; active?: unknown; adminOk?: unknown };
      return { ok: true, kind: "group", group: typeof g.group === "string" ? g.group : item.group, active: g.active === true, adminOk: g.adminOk === true };
    }
    if (item.kind === "optout") return { ok: true, kind: "optout" };
    if (item.kind === "alias") return { ok: true, kind: "alias" };
    const r = (isObj(body) ? body : {}) as { id?: unknown; deduped?: unknown };
    return { ok: true, kind: "source", id: typeof r.id === "number" ? r.id : 0, deduped: r.deduped === true };
  }
  const code = isObj(body) && typeof body.error === "string" ? body.error : "";
  if (response.status === 403 && (code === "not_allowlisted" || code === "opted_out")) {
    return { ok: false, retry: false, error: code, status: 403 };
  }
  if (response.status === 400) return { ok: false, retry: false, error: "invalid", status: 400 };
  if (response.status >= 500) return { ok: false, retry: true, error: "network" };
  return { ok: false, retry: false, error: "http", status: response.status };
}

