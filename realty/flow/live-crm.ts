import { PlaceDirectory, placesEnabled, primaryPlaceName, tagsByListing, type ListingPlaceRow, type PlaceAliasRow, type PlaceRow, type PlaceTag } from "./places.ts";
import { PlaceIndex } from "./place-index.ts";
import { Crm, crmEnv, type CrmClientDemand } from "../crm.ts";
import type { Currency, Inquiry, ListingType } from "./engine.ts";
import type { CrmSource, FlowAgent, Listing } from "./source.ts";
import { channelFromSource, propertyKindFromCrm } from "./taxonomy.ts";
import { runtimeEnv } from "./env.ts";
import { listingIsFurnishingFlexible } from "./furnishing.ts";
import { lotSqftOfListing } from "./size.ts";
import { currencyOrDefault } from "./money-amount.ts";
import { listingTypeOfWord } from "./property-category.ts";

/**
 * The lead flow's CrmSource over the live 1on1 CRM, read-only. Every request goes through Crm.read /
 * Crm.readAll (GETs on /rest/v1, signed in as the bot login); this file never calls Crm.apply and never
 * sends POST/PATCH/PUT/DELETE to the REST API, whatever ONEON1_CRM_WRITES says. Columns are the ones in
 * the project's table catalog; nothing else is selected.
 *
 * Not in the CRM, so left unset: viewingArrangements (no column; the listing audit flags it) and
 * Inquiry.budget (no budget column on either inquiry table; the message isn't parsed for one).
 *
 * A property with no property_agents row gets agentId 0. No agent has id 0, so routing finds no listing
 * agent and falls through to the agents covering the area and type, the same as a general inquiry.
 *
 * A table the bot login can't read is treated as empty and named in `missing`, so one refused table
 * (images, locations...) doesn't lose the rest. If every table is refused (or sign-in fails) it throws.
 */

type Row = Record<string, unknown>;

const PAGE = 1000;
const MAX_ROWS = 20_000;
/** agents(), listings() and inquiries() in one tick share one read of the property tables. */
const CACHE_MS = 30_000;
/** The CRM's place list (placeList) is read at most this often. */
const PLACE_LIST_MS = 10 * 60_000;

const BUNDLE_TABLES = ["properties", "property_agents", "images", "locations"];
/** The tables an Auto-Match alert run can't do without (readHealth): the agents, and the listings and their holders. */
const READ_FOR_ALERTS = ["agents", "properties", "property_agents"];

const PROPERTY_COLS = [
  "id", "title", "price", "currency", "listing_type", "furnished_status", "address", "city", "region",
  "property_type", "bedrooms", "bathrooms", "square_feet", "lot_size", "features", "url", "google_maps_url",
  "neighborhood", "hoa_fees", "property_taxes", "status", "slug", "show_on_website", "price_ttd_equiv", "style", "usage", "deal",
].join(",");
/**
 * The structured lot size (lot_size_value, lot_size_unit), read only. A CRM without these columns refuses the read, so the properties
 * are read again without them (see readProperties): the lot is then only what lot_size text says.
 */
const LOT_COLS = "lot_size_value,lot_size_unit";
/**
 * The floor-or-land marker of square_feet (CRM draft PR #62, docs/size-requirements.md, not merged: the column may be missing on the
 * live CRM, so it is read only when the CRM has it). See readProperties.
 */
export const PROPERTY_SIZE_COLUMNS = ["size_basis"];
/**
 * Whether the stored size is the smallest unit or lot (CRM size_is_from; Builder adding the column). A CRM without it refuses the
 * richest tier, so the properties are read again without it (see readProperties): sizeIsFrom is then false.
 */
export const PROPERTY_SIZE_FROM_COLUMN = "size_is_from";
/** A refused column tier is tried again this long after the CRM refused it. */
const COLUMN_RETRY_MS = 10 * 60_000;
/**
 * The properties' column tiers, richest first: size_is_from with size_basis and the lot columns, then size_basis and the lot
 * columns, then the lot columns alone, then the plain list (always last). A missing new column never drops the listings.
 */
const PROPERTY_TIERS = [
  `${PROPERTY_COLS},${LOT_COLS},${PROPERTY_SIZE_COLUMNS.join(",")},${PROPERTY_SIZE_FROM_COLUMN}`,
  `${PROPERTY_COLS},${LOT_COLS},${PROPERTY_SIZE_COLUMNS.join(",")}`,
  `${PROPERTY_COLS},${LOT_COLS}`,
  PROPERTY_COLS,
];

/** The owner's public site (simplyintense/realtyf1on1inalsite, PUBLIC_SITE_ORIGIN). */
export const PUBLIC_SITE_ORIGIN = "https://1on1realtors.com";

/**
 * The listing's public page on the owner's site, from the raw CRM row, as the site defines it (listingIsPublic, listingPath):
 * shown when show_on_website isn't false and the raw status is active or pending (blank counts as active). A listing that
 * isn't public has no link (null). Read the raw status here, before statusOf.
 */
export function publicListingUrl(row: Row): string | null {
  const status = (str(row.status) ?? "active").toLowerCase();
  const isPublic = row.show_on_website !== false && (status === "active" || status === "pending");
  if (!isPublic) return null;
  const slug = str(row.slug);
  return `${PUBLIC_SITE_ORIGIN}${slug ? `/property/${slug}` : `/listing/${row.id}`}`;
}

/**
 * The live read-only CRM when ONEON1_CRM_* are all set (and valid); otherwise `fallback()` (the CLI and
 * tests pass loadFixtureCrm from realty/node/jsonl.ts). No fallback and no CRM env is an error: this
 * module stays free of file access, so it can't load the fixture itself.
 */
export function crmSourceFromEnv(env: Record<string, string | undefined> = runtimeEnv(), fetcher?: typeof fetch, fallback?: () => CrmSource): CrmSource {
  const e = crmEnv(env);
  if (!e) {
    if (fallback) return fallback();
    throw new Error("ONEON1_CRM_* isn't set (or isn't valid) and no fallback CRM source was given");
  }
  return new LiveCrmSource(new Crm(e, fetcher), { places: placesEnabled(env) });
}

type Bundle = {
  listings: Listing[];
  byProperty: Map<string, Listing>;
  /** Per agent: city/neighborhood/region of every property linked to them, and their listings' types. */
  agentAreas: Map<number, Set<string>>;
  agentTypes: Map<number, Set<ListingType>>;
};

export class LiveCrmSource implements CrmSource {
  private readonly crm: Crm;
  private readonly now: () => number;
  private cache: { at: number; bundle: Promise<Bundle> } | null = null;
  /** Tables the last reads couldn't get (refused); their part was treated as empty. */
  readonly missing = new Set<string>();
  private readonly lastError = new Map<string, unknown>();

  /** DESK_CONTROLLED_PLACES: read the CRM's place list and listing tags with the properties (read only). */
  private readonly places: boolean;
  private directory: PlaceDirectory | null = null;
  private placeCache: { at: number; list: Promise<PlaceIndex | null> } | null = null;
  /** Per column tier (PROPERTY_TIERS, the plain list excepted): when it is tried again after the CRM refused it (ms; 0: try now). */
  private tierRetryAt = PROPERTY_TIERS.map(() => 0);

  constructor(crm: Crm, opts: { now?: () => number; places?: boolean } = {}) {
    this.crm = crm;
    this.now = opts.now ?? Date.now;
    this.places = !!opts.places;
  }

  /**
   * The CRM's place list, read with the last bundle; null when the flag is off or the list couldn't be read (matching then uses
   * the old area text only, as before).
   */
  async placeDirectory(): Promise<PlaceDirectory | null> {
    if (!this.places) return null;
    await this.bundle().catch(() => null);
    return this.directory;
  }

  /**
   * Whether the last reads gave everything an Auto-Match run needs. Incomplete when the agents, properties or property_agents table
   * was refused (or failed), or DESK_CONTROLLED_PLACES is on and the place list isn't there. Call after agents() and listings().
   * Only reports; what agents() and listings() return is unchanged.
   */
  readHealth(): { complete: boolean; missing: string[] } {
    const missing = READ_FOR_ALERTS.filter((t) => this.missing.has(t));
    if (this.places && !this.directory) missing.push("places");
    return { complete: missing.length === 0, missing };
  }

  /** The buyers and tenants for the vendor matching, read only (Crm.clientDemand). Read per call, not cached. */
  clientDemand(): Promise<CrmClientDemand[]> {
    return this.crm.clientDemand();
  }

  async agents(): Promise<FlowAgent[]> {
    const [rows, bundle] = await Promise.all([this.soft("agents", () => this.crm.readAll("agents", "id,name,email,phone")), this.bundle()]);
    this.throwIfAllRefused(["agents", ...BUNDLE_TABLES]);
    return (rows ?? []).map((r) => {
      const id = Number(r.id);
      const areas = [...(bundle.agentAreas.get(id) ?? [])];
      const types = [...(bundle.agentTypes.get(id) ?? [])];
      return {
        id,
        name: str(r.name) ?? "",
        email: str(r.email),
        phone: str(r.phone),
        areas,
        // No listings (or none with a usable type): can still take general inquiries of either type.
        listingTypes: types.length ? types : (["sale", "rent"] as ListingType[]),
      };
    });
  }

  async listings(): Promise<Listing[]> {
    const bundle = await this.bundle();
    this.throwIfAllRefused(BUNDLE_TABLES);
    return bundle.listings;
  }

  async inquiries(): Promise<Inquiry[]> {
    const [bundle, props, contacts] = await Promise.all([
      this.bundle(),
      this.soft("property_inquiries", () =>
        this.crm.readAll("property_inquiries", "id,property_id,name,email,phone,message,created_at", { deleted_at: "is.null" }),
      ),
      this.soft("contact_submissions", () =>
        this.crm.readAll("contact_submissions", "id,name,email,phone,message,created_at", { deleted_at: "is.null" }),
      ),
    ]);
    const out: { at: string; inq: Inquiry }[] = [];
    const add = (r: Row, source: "property_inquiry" | "website_contact") => {
      const listingId = r.property_id == null || r.property_id === "" ? null : String(r.property_id);
      const listing = listingId ? bundle.byProperty.get(listingId) : undefined;
      const message = str(r.message) ?? "";
      out.push({
        at: str(r.created_at) ?? "",
        inq: {
          ref: String(r.id),
          source,
          name: str(r.name) ?? "",
          phone: str(r.phone),
          email: str(r.email),
          listingId,
          listingType: listing?.listingType ?? null,
          area: listing?.area || null,
          budget: null,
          beds: listing ? listing.beds : null,
          message,
          channel: channelFromSource(source, message),
          propertyKind: listing?.propertyKind ?? null,
        },
      });
    };
    this.throwIfAllRefused(["property_inquiries", "contact_submissions"]);
    for (const r of props ?? []) add(r, "property_inquiry");
    for (const r of contacts ?? []) add(r, "website_contact");
    out.sort((a, b) => a.at.localeCompare(b.at));
    return out.map((x) => x.inq);
  }

  private bundle(): Promise<Bundle> {
    if (this.cache && this.now() - this.cache.at < CACHE_MS) return this.cache.bundle;
    const bundle = this.loadBundle();
    this.cache = { at: this.now(), bundle };
    bundle.catch(() => {
      if (this.cache?.bundle === bundle) this.cache = null;
    });
    return bundle;
  }

  private async loadBundle(): Promise<Bundle> {
    const [propsOrNull, linksOrNull, imagesOrNull, locationsOrNull, featuresOrNull] = await Promise.all([
      this.soft("properties", () => this.readProperties()),
      // A join table may have no id column, so it pages by its own key instead of readAll's id.asc.
      this.soft("property_agents", () => this.pages("property_agents", "property_id,agent_id", "property_id.asc,agent_id.asc")),
      this.soft("images", () => this.crm.readAll("images", "property_id")),
      this.soft("locations", () => this.pages("locations", "property_id,address,google_maps_url", "property_id.asc")),
      this.soft("listing_features", () => this.pages("listing_features", "property_id,feature_code", "property_id.asc,feature_code.asc")),
    ]);

    const [props, links, images, locations, featureRows] = [propsOrNull ?? [], linksOrNull ?? [], imagesOrNull ?? [], locationsOrNull ?? [], featuresOrNull ?? []];
    // Controlled places (flag on): the list and each listing's tags. A refused or missing table is no tags, never a failed read.
    const placeData = this.places ? await this.loadPlaces() : null;
    this.directory = placeData?.directory ?? null;
    const agentOf = new Map<string, number>();
    for (const r of links) {
      const key = String(r.property_id);
      if (!agentOf.has(key) && r.agent_id != null) agentOf.set(key, Number(r.agent_id));
    }
    const photos = new Map<string, number>();
    for (const r of images) {
      if (r.property_id == null) continue;
      const key = String(r.property_id);
      photos.set(key, (photos.get(key) ?? 0) + 1);
    }
    const loc = new Map<string, Row>();
    for (const r of locations) if (r.property_id != null && !loc.has(String(r.property_id))) loc.set(String(r.property_id), r);
    const featureCodes = new Map<string, string[]>();
    for (const r of featureRows) {
      const code = str(r.feature_code);
      if (r.property_id == null || !code) continue;
      const key = String(r.property_id);
      featureCodes.set(key, [...(featureCodes.get(key) ?? []), code]);
    }

    const listings: Listing[] = [];
    const agentAreas = new Map<number, Set<string>>();
    const agentTypes = new Map<number, Set<ListingType>>();
    for (const r of props) {
      const agentId = agentOf.get(String(r.id)) ?? 0;
      const l = toListing(r, agentId, photos.get(String(r.id)) ?? 0, loc.get(String(r.id)), featureCodes.get(String(r.id)) ?? null);
      if (l && placeData) {
        const tags = placeData.tags.get(l.id);
        const primary = tags ? primaryPlaceName(placeData.directory, tags) : null;
        if (tags?.length) l.placeTags = tags;
        // The place list is the location source; the old text stays as legacyArea for taught pairs and is used when there are no tags.
        if (primary && primary !== l.area) {
          if (l.area) l.legacyArea = l.area;
          l.area = primary;
        }
      }
      if (l) listings.push(l);
      if (!agentId) continue;
      const areas = agentAreas.get(agentId) ?? new Set<string>();
      for (const a of [r.city, r.neighborhood, r.region]) if (str(a)) areas.add(str(a) as string);
      agentAreas.set(agentId, areas);
      if (l) agentTypes.set(agentId, (agentTypes.get(agentId) ?? new Set<ListingType>()).add(l.listingType));
    }
    return { listings, byProperty: new Map(listings.map((l) => [l.id, l])), agentAreas, agentTypes };
  }

  /**
   * The properties in the richest column tier the CRM accepts. A tier it refuses (an older schema without those columns) is skipped
   * for COLUMN_RETRY_MS, then tried again; the plain list is always the last try, so listings never vanish over a column. A failure
   * that isn't about the columns (sign-in, network) comes back on the plain read too, and is thrown from there.
   */
  private async readProperties(): Promise<Row[]> {
    for (let i = 0; i < PROPERTY_TIERS.length - 1; i++) {
      if (this.now() < this.tierRetryAt[i]) continue;
      try {
        return await this.crm.readAll("properties", PROPERTY_TIERS[i]);
      } catch {
        this.tierRetryAt[i] = this.now() + COLUMN_RETRY_MS;
      }
    }
    return this.crm.readAll("properties", PROPERTY_TIERS[PROPERTY_TIERS.length - 1]);
  }

  /**
   * The CRM's place list for the WhatsApp search: the places and their old spellings only (no listing tags, no properties). Read
   * only, and kept PLACE_LIST_MS. Null when DESK_CONTROLLED_PLACES is off, or when the read fails (the search then uses the old text).
   */
  placeList(): Promise<PlaceIndex | null> {
    if (!this.places) return Promise.resolve(null);
    if (!this.placeCache || this.now() - this.placeCache.at >= PLACE_LIST_MS) {
      this.placeCache = { at: this.now(), list: this.readPlaceList().catch(() => null) };
    }
    return this.placeCache.list;
  }

  private async readPlaceList(): Promise<PlaceIndex | null> {
    const { places, aliases } = await this.readPlaceTables();
    return places.length ? new PlaceIndex(places, aliases) : null;
  }

  /** The place and alias tables, as the CRM sends them. A refused read throws (the callers turn that into null). */
  private async readPlaceTables(): Promise<{ places: PlaceRow[]; aliases: PlaceAliasRow[] }> {
    const [places, aliases] = await Promise.all([
      this.crm.readAll("places", "id,slug,name,kind,umbrella_slug,parent_id,active"),
      this.pages("place_aliases", "place_id,alias_norm", "alias_norm.asc"),
    ]);
    return { places: places as unknown as PlaceRow[], aliases: aliases as unknown as PlaceAliasRow[] };
  }

  private async loadPlaces(): Promise<{ directory: PlaceDirectory; tags: Map<string, PlaceTag[]> } | null> {
    try {
      const [{ places, aliases }, tags] = await Promise.all([
        this.readPlaceTables(),
        this.pages("listing_places", "property_id,place_id,is_primary,relation", "property_id.asc,place_id.asc"),
      ]);
      if (!places.length) return null;
      return { directory: new PlaceDirectory(places, aliases), tags: tagsByListing(tags as unknown as ListingPlaceRow[]) };
    } catch {
      return null;
    }
  }

  /** Like Crm.readAll, but with an explicit order for tables that may not have an id column. */
  private async pages(table: string, select: string, order: string): Promise<Row[]> {
    const out: Row[] = [];
    for (let off = 0; off < MAX_ROWS; off += PAGE) {
      const rows = await this.crm.read(table, { select, order, limit: String(PAGE), offset: String(off) });
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  }

  /** The table's rows, or null (and the table named in `missing`) if the read failed. */
  private async soft(table: string, read: () => Promise<Row[]>): Promise<Row[] | null> {
    try {
      const rows = await read();
      this.missing.delete(table);
      this.lastError.delete(table);
      return rows;
    } catch (err) {
      this.missing.add(table);
      this.lastError.set(table, err);
      return null;
    }
  }

  /** Every table this call needed failed (sign-in refused, or no access at all): that's an error, not "no data". */
  private throwIfAllRefused(tables: string[]) {
    if (tables.every((t) => this.missing.has(t))) throw this.lastError.get(tables[0]) ?? new Error("the 1on1 CRM refused every table");
  }
}

function toListing(r: Row, agentId: number, photoCount: number, loc: Row | undefined, featureCodes: string[] | null): Listing | null {
  const propertyKind = propertyKindFromCrm(str(r.listing_type), str(r.property_type)) ?? undefined;
  // The CRM's deal (buy or rent) decides sale or rent when it is set; else the listing_type as it always was.
  let listingType = listingTypeOfDeal(str(r.deal)) ?? listingTypeFromCrm(str(r.listing_type));
  // Neither the deal nor the listing_type says: the title may ("House for Rent"), when it says one of them.
  listingType ??= listingTypeFromTitle(str(r.title));
  if (!listingType) {
    // No usable rent/sale type: keep land and commercial (as sale), skip anything else rather than guess.
    if (propertyKind === "land" || propertyKind === "commercial") listingType = "sale";
    else return null;
  }
  const hoa = numOrNull(r.hoa_fees);
  const taxes = numOrNull(r.property_taxes);
  const features = r.features;
  const amenities = Array.isArray(features)
    ? features.map((f) => (typeof f === "string" ? f.trim() : "")).filter(Boolean)
    : str(features)
      ? [str(features) as string]
      : [];
  return {
    id: String(r.id),
    title: str(r.title) ?? "",
    listingType,
    area: str(r.neighborhood) ?? str(r.city) ?? str(r.region) ?? "",
    price: numOrNull(r.price) ?? 0,
    currency: currencyOf(r.currency),
    ttdEquiv: numOrNull(r.price_ttd_equiv),
    beds: numOrNull(r.bedrooms) ?? 0,
    baths: numOrNull(r.bathrooms) ?? 0,
    agentId,
    status: statusOf(r.status),
    url: publicListingUrl(r) ?? "",
    propertyKind,
    address: str(r.address) ?? str(loc?.address),
    directions: str(r.google_maps_url) ?? str(loc?.google_maps_url),
    fees: hoa === null && taxes === null ? null : (hoa ?? 0) + (taxes ?? 0),
    squareFeet: measure(r.square_feet),
    sizeBasis: sizeBasisOf(r.size_basis),
    sizeIsFrom: sizeIsFromOf(r.size_is_from),
    lotSize: measure(r.lot_size),
    lotSqft: lotSqftOfListing(r),
    amenities: amenities.length ? amenities : null,
    furnishing: str(r.furnished_status),
    furnishingFlexible: listingIsFurnishingFlexible({ furnishing: str(r.furnished_status), amenities: amenities.length ? amenities : null }),
    viewingArrangements: null,
    photoCount,
    style: str(r.style),
    usage: str(r.usage),
    features: featureCodes,
  };
}

export function listingTypeFromCrm(v: string | null): ListingType | null {
  return listingTypeOfWord(v);
}

/** A title that says "for rent", "to let" or "for lease" (and not "for sale") is a rent; "for sale" (and not those) a sale; else null. */
export function listingTypeFromTitle(title: string | null | undefined): ListingType | null {
  const t = title ?? "";
  const rent = /\b(?:for|to)\s+(?:rent|let|lease)\b/i.test(t);
  const sale = /\bfor\s+sale\b/i.test(t);
  return rent === sale ? null : rent ? "rent" : "sale";
}

/** The CRM's deal as a listing type: buy is sale, rent is rent; anything else (or null) is null, so listing_type decides. */
export function listingTypeOfDeal(v: string | null): ListingType | null {
  const t = (v ?? "").trim().toLowerCase();
  if (t === "buy") return "sale";
  if (t === "rent") return "rent";
  return null;
}

export function statusOf(v: unknown): Listing["status"] {
  const s = (str(v) ?? "").toLowerCase().replace(/[-_\s]+/g, " ");
  if (["sold", "rented", "let"].includes(s)) return "sold";
  if (["withdrawn", "unavailable", "off market", "on hold", "under offer", "under contract", "inactive", "draft", "archived", "expired", "hidden"].includes(s)) return "withdrawn";
  return "active";
}

/** "Currently rented", "currently let" and "tenanted" mean a listing still for sale or rent, so they are not unavailable. */
const STILL_AVAILABLE = /\b(?:currently\s+rented|currently\s+let|tenanted)\b/gi;

/**
 * True when a listing's title says it is not available now: on hold, under offer, under contract, sold or rented. A sale listing that
 * is currently rented or tenanted is still for sale, so those words don't count. Pure. Automatch leaves such listings out.
 */
export function listingTitleUnavailable(title: string | null | undefined): boolean {
  return /\b(?:on\s+hold|under\s+(?:offer|contract)|sold|rented)\b/i.test((title ?? "").replace(STILL_AVAILABLE, " "));
}

/** USD or TTD in the CRM's wording ("usd", "US$", "US dollars"); anything else, blank included, is TTD. */
const currencyOf = (v: unknown): Currency => currencyOrDefault(str(v));

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
}

function numOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The CRM's size_basis as the listing's marker: "floor", "land" or "unclear"; anything else (or no column) is null, not marked. */
function sizeBasisOf(v: unknown): Listing["sizeBasis"] {
  return v === "floor" || v === "land" || v === "unclear" ? v : null;
}

/** The CRM's size_is_from: only an explicit true counts; missing, false, or any other value is false. */
function sizeIsFromOf(v: unknown): boolean {
  return v === true;
}

function measure(v: unknown): string | number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  return str(v);
}
