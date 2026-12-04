import type { PlaceTag } from "./places.ts";
import type { Agent } from "../agents.ts";
import type { Currency, Inquiry, ListingType } from "./engine.ts";
import type { PropertyKind } from "./taxonomy.ts";

/**
 * What the lead flow reads from the CRM: agents (with the areas and listing types they cover), our
 * listings and new inquiries. FixtureCrm.from(data) is the fixture (fixtures/crm.json, made-up people);
 * LiveCrmSource (live-crm.ts) is the read-only live adapter. No file access in this module.
 */

export type FlowAgent = Agent & { areas: string[]; listingTypes: ListingType[] };

export type Listing = {
  id: string;
  title: string;
  listingType: ListingType;
  area: string;
  price: number;
  currency: Currency;
  /** The CRM's price_ttd_equiv: the listing's price in TTD. Matching compares a TTD request on this when it's set. */
  ttdEquiv?: number | null;
  beds: number;
  baths: number;
  agentId: number;
  status: "active" | "sold" | "withdrawn";
  url: string;
  /** The area is the desk's guess (a pending place guess), not the post's own words: staff and agents are never told it is the area. */
  areaGuess?: boolean;
  // Optional detail for the listing audit (listing-audit.ts). Missing means the field is flagged.
  propertyKind?: PropertyKind;
  address?: string | null;
  /** A Google Maps link or written directions. */
  directions?: string | null;
  /** HOA, taxes or other fees; 0 counts as present. */
  fees?: number | null;
  squareFeet?: string | number | null;
  /**
   * Whether squareFeet is the building's floor area or the land, from the CRM's size_basis: "floor", "land", or "unclear" (the column's
   * default, until someone marks it). Null or missing: not marked, so the text is read as it always was (size-gate.ts).
   */
  sizeBasis?: "floor" | "land" | "unclear" | null;
  /**
   * The stored size is the smallest unit or lot (CRM size_is_from). True: a larger ask still fits (size-gate.ts). Missing or false:
   * the figure is exact, as before.
   */
  sizeIsFrom?: boolean;
  lotSize?: string | number | null;
  /**
   * The lot in canonical sq ft, for matching a request's lot size: the CRM's lot_size_value and lot_size_unit when set, else the old
   * lot_size text when it reads as a size (flow/size.ts lotSqftOfListing). null or missing: the listing gives none, so nothing is compared.
   */
  lotSqft?: number | null;
  /** Utilities, parking, amenities. */
  amenities?: string[] | string | null;
  /** The CRM's style (house, apartment-townhouse, land, office-building, office-space, warehouse, venue). Null or missing: unknown. */
  style?: string | null;
  /** The CRM's usage (residential, commercial, agricultural). Null or missing: unknown. */
  usage?: string | null;
  /** The CRM's feature codes (listing_features, e.g. pool, gym). Null when the listing names none, or the table can't be read. */
  features?: string[] | null;
  furnishing?: string | null;
  /** True when the owner is willing to furnish or unfurnish (a rental flag, idea 5). */
  furnishingFlexible?: boolean;
  /** No CRM column for this: it stays flagged until someone fills it in. */
  viewingArrangements?: string | null;
  photoCount?: number;
  /** The CRM's place tags (listing_places), only when DESK_CONTROLLED_PLACES is on and the listing has any. */
  placeTags?: PlaceTag[];
  /** The old area text (neighborhood, else city, else region) when `area` was set from the primary place tag. */
  legacyArea?: string;
};

export interface CrmSource {
  agents(): Promise<FlowAgent[]>;
  listings(): Promise<Listing[]>;
  inquiries(): Promise<Inquiry[]>;
}

export type Fixture = { agents: FlowAgent[]; listings: Listing[]; inquiries: Inquiry[] };

export class FixtureCrm implements CrmSource {
  private readonly data: Fixture;

  constructor(data: Fixture) {
    this.data = data;
  }

  static from(data: Fixture): FixtureCrm {
    return new FixtureCrm(data);
  }

  async agents() {
    return this.data.agents;
  }

  async listings() {
    return this.data.listings;
  }

  async inquiries() {
    return this.data.inquiries;
  }
}
