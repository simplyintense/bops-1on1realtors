import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { dateAst } from "@/realty/node/group-posts.ts";
import { PeriskopeStore, requestIdOf } from "@/realty/node/periskope-store.ts";
import { photoIndex, type PhotoIndex } from "@/realty/node/listing-media.ts";
import { recordRealtySearchEvent, SearchInputError, searchInputFrom, withSearchStore, type SearchInput, type SearchRow, type Tab } from "@/realty/node/search-store.ts";
import { REQUEST_LIMIT, requestCriteriaFromParams, sortFromParams, type RequestsResult } from "@/realty/flow/requests.ts";
import { staffRequests } from "@/realty/node/requests.ts";
import { placeIndexFor, readAreaFilter } from "@/realty/node/search-places.ts";
import { buildPlaceLocationOptions, type PlaceIndex, type PlaceOption } from "@/realty/flow/place-index.ts";
import { rowPlaceOf, type AreaPlace } from "@/realty/flow/search-places.ts";
import { FURNISHED_KIND, furnishedCodeOf } from "@/realty/flow/search-filters.ts";
import { FURNISHING_LABELS } from "@/realty/flow/furnishing.ts";
import { SQFT_PER_ACRE } from "@/realty/flow/size.ts";
import { viewer } from "../viewer";
import { periskopeRoot } from "@/realty/node/periskope-root.ts";
import { RequestsFeed } from "./requests-feed";
import { Notice } from "../notice";
import { PhotoThumbs } from "../photo-thumbs";
import { staffMayOpen } from "../staff-pages";
import { sourceFrom, toSearchParams, type RawParams } from "./source";
import { PAGE_SIZE, hrefWithParams, pageFromSearch, resolvePage } from "@/realty/flow/pagination.ts";
import { PaginationBar } from "../pagination-bar";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Message Search (WA) · 1on1 Realtors staff", robots: { index: false, follow: false } };

type Params = RawParams;

const TABS: { tab: Tab; label: string }[] = [
  { tab: "supply", label: "Supply" },
  { tab: "demand", label: "Demand" },
  { tab: "vague", label: "Needs explanation" },
];

/** A link to this page with the same filters and one or more changed. */
function hrefWith(raw: Params, changes: Record<string, string | undefined>): string {
  return hrefWithParams("/realty/search", raw, changes);
}

const money = (r: SearchRow) => (r.price == null ? "" : `${r.price.toLocaleString("en-US")}${r.currency ? ` ${r.currency}` : ""}`);
const snippet = (s: string | null) => {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return one.length > 160 ? `${one.slice(0, 159)}…` : one;
};

/**
 * Supply & Demand, for any signed-in staff. Two sources: the WhatsApp groups (the default: the supply, demand and
 * needs-explanation queue, with filters as a plain GET form; rows link to the stored post; needs-explanation rows are taught on
 * the Teach Bops page, teachers only) and the online feed (?source=online: the market's co-broke buyer requests, the old Requests
 * page, owners only).
 * Owners only, on this page: the online feed, the JSON export, the group name and filter, the owner's explanations and the
 * original text (the same fields the agent search leaves out). Their APIs (app/api/realty/search, export) stay owner-only.
 */
export default async function SearchPage({ searchParams }: { searchParams: Promise<Params> }) {
  const { email, owner, teacher, staff, deskAdmin } = await viewer();
  if (!staffMayOpen({ owner, staff })) redirect("/realty/desk");
  // One event per authorized query, for either source (the redirect above means a viewer who is turned away is not logged).
  // recordRealtySearchEvent never throws. setImmediate keeps the insert off the page's critical path so a locked
  // database cannot delay the search itself.
  const root = periskopeRoot();
  const who = email;
  setImmediate(() => recordRealtySearchEvent(root, who));
  const raw = await searchParams;
  // Only owners reach the online feed, and a non-owner's group filter is ignored (the group name is not theirs to search by).
  const source = deskAdmin ? sourceFrom(raw) : "groups";
  const filters: Params = deskAdmin ? raw : { ...raw, group: undefined };
  const sourceNav = (
    <nav aria-label="Source" className="mt-6 flex flex-wrap gap-2">
      <Link href={hrefWith(raw, { source: undefined, offset: undefined, page: undefined })} className="rt-chip" aria-pressed={source === "groups"}>
        WhatsApp groups
      </Link>
      {deskAdmin ? (
        <Link href={hrefWith(raw, { source: "online", kind: undefined, offset: undefined, page: undefined })} className="rt-chip" aria-pressed={source === "online"}>
          Online feed
        </Link>
      ) : null}
    </nav>
  );

  if (source === "online") {
    const params = toSearchParams(raw);
    const c = requestCriteriaFromParams(params);
    // Never throws out of the page: a failure is the feed's error notice.
    const result = await staffRequests(c, { limit: REQUEST_LIMIT, email }).catch((): RequestsResult => ({ status: "error", reason: "unavailable" }));
    return (
      <main className="mx-auto w-full max-w-7xl px-5 py-10">
        <p className="rt-eyebrow">Owners only · read-only</p>
        <h1 className="mt-2 text-3xl font-semibold">Message Search (WA)</h1>
        <p className="rt-muted mt-3">
          Co-broke buyer requests from the WhatsApp and email feed, through the online market. Nothing here is sent or written. Agencies, dates,
          areas, budgets, beds and property types are shown; buyers&apos; names and contact details are not.
        </p>
        {sourceNav}
        <RequestsFeed c={c} sort={sortFromParams(params)} params={params} result={result} />
      </main>
    );
  }

  let input: SearchInput = { kind: "supply" };
  let error: string | null = null;
  try {
    input = searchInputFrom(filters);
  } catch (e) {
    if (!(e instanceof SearchInputError)) throw e;
    error = e.message;
  }
  const tab = input.kind ?? "supply";
  const requested = pageFromSearch(filters, PAGE_SIZE);
  // The area is read through the CRM's place list when it is on (null, or the list unreadable: the text search as before).
  const places: PlaceIndex | null = error ? null : await placeIndexFor(process.env);
  const scoped = error
    ? null
    : withSearchStore(root, (store) => {
        const read = readAreaFilter(store, input, places);
        const page = resolvePage(requested, PAGE_SIZE, (offset, limit) => {
          const r = store.search({ ...read.input, limit, offset });
          return { rows: r.rows, total: r.total };
        });
        // The Area suggestions: the places this tab's stored values name, from the same index (no extra read of the posts).
        const options = places ? buildPlaceLocationOptions(places, store.areaValues(tab)) : [];
        return { found: page, place: read.place, options };
      });
  const found = scoped?.found ?? null;
  const place: AreaPlace | null = scoped?.place ?? null;
  const areaOptions: PlaceOption[] = scoped?.options ?? [];
  const photos = photoIndex(new PeriskopeStore(periskopeRoot()));
  const val = (k: string) => {
    const v = raw[k];
    return Array.isArray(v) ? v[0] ?? "" : v ?? "";
  };
  const columns = deskAdmin ? 12 : 11;

  return (
    <main className="mx-auto w-full max-w-7xl px-5 py-10">
      <p className="rt-eyebrow">Staff · read-only</p>
      <h1 className="mt-2 text-3xl font-semibold">Message Search (WA)</h1>
      <p className="rt-muted mt-3">
        Listings and buyer or renter requests from the allowlisted groups, de-duplicated across groups. Posts too vague to
        match wait in Needs explanation. Times are AST.
        {deskAdmin ? (
          <>
            {" "}
            <a className="rt-link" href="/api/realty/search/export">
              Download all tabs (JSON)
            </a>
          </>
        ) : null}
      </p>

      {sourceNav}

      <nav aria-label="Tabs" className="mt-3 flex flex-wrap gap-2" data-tour="search-tabs">
        {TABS.map((t) => (
          <Link key={t.tab} href={hrefWith(raw, { kind: t.tab, offset: undefined, page: undefined })} className="rt-chip" aria-pressed={tab === t.tab}>
            {t.label}
          </Link>
        ))}
      </nav>

      <form method="get" action="/realty/search" className="mt-6 grid gap-3 sm:grid-cols-4" data-tour="search-filters">
        <input type="hidden" name="kind" value={tab} />
        <input name="q" defaultValue={val("q")} placeholder="Keywords" className="rt-field" aria-label="Keywords" />
        <input name="area" defaultValue={val("area")} placeholder="Area" className="rt-field" aria-label="Area" list="area-places" />
        <datalist id="area-places">
          {areaOptions.map((o) => (
            <option key={`${o.kind}:${o.label}`} value={o.value} label={o.label} />
          ))}
        </datalist>
        <input name="development" defaultValue={val("development")} placeholder="Development" className="rt-field" aria-label="Development" />
        <input name="agent" defaultValue={val("agent")} placeholder="Agent name or phone" className="rt-field" aria-label="Agent" />
        <input name="minPrice" defaultValue={val("minPrice")} inputMode="numeric" placeholder="Min price" className="rt-field" aria-label="Min price" />
        <input name="maxPrice" defaultValue={val("maxPrice")} inputMode="numeric" placeholder="Max price" className="rt-field" aria-label="Max price" />
        <input name="beds" defaultValue={val("beds")} inputMode="numeric" placeholder="Beds" className="rt-field" aria-label="Beds" />
        <input name="type" defaultValue={val("type")} placeholder="Type (house, apartment…)" className="rt-field" aria-label="Type" />
        <select name="listingType" defaultValue={val("listingType")} className="rt-field" aria-label="Sale, rent or short let">
          <option value="">Sale, rent or short let</option>
          <option value="sale">Sale</option>
          <option value="rent">Rent</option>
          <option value="shortlet">Short let</option>
        </select>
        <select name="style" defaultValue={val("style")} className="rt-field" aria-label="Style">
          <option value="">Any style</option>
          <option value="apartment-townhouse">Apartment or townhouse</option>
          <option value="house">House</option>
          <option value="land">Land</option>
          <option value="office-building">Office building</option>
          <option value="office-space">Office space</option>
          <option value="venue">Venue</option>
          <option value="warehouse">Warehouse</option>
        </select>
        <select name="usage" defaultValue={val("usage")} className="rt-field" aria-label="Usage">
          <option value="">Any usage</option>
          <option value="residential">Residential</option>
          <option value="commercial">Commercial</option>
          <option value="agricultural">Agricultural</option>
        </select>
        <input name="features" defaultValue={val("features")} placeholder="Features: pool, gated…" className="rt-field" aria-label="Features" />
        <select name="furnishedStatus" defaultValue={val("furnishedStatus")} className="rt-field" aria-label="Furnished">
          <option value="">Any furnishing</option>
          <option value="FF">FF · Fully furnished</option>
          <option value="FFE">FFE · Fully furnished &amp; equipped</option>
          <option value="SF">SF · Semi-furnished</option>
          <option value="UF">UF · Unfurnished</option>
        </select>
        <input name="minSquareFeet" defaultValue={val("minSquareFeet")} inputMode="numeric" placeholder="Min floor sq ft" className="rt-field" aria-label="Min floor sq ft" />
        <input name="maxSquareFeet" defaultValue={val("maxSquareFeet")} inputMode="numeric" placeholder="Max floor sq ft" className="rt-field" aria-label="Max floor sq ft" />
        <input name="minLotSize" defaultValue={val("minLotSize")} inputMode="decimal" placeholder="Min lot size" className="rt-field" aria-label="Min lot size" />
        <input name="maxLotSize" defaultValue={val("maxLotSize")} inputMode="decimal" placeholder="Max lot size" className="rt-field" aria-label="Max lot size" />
        <select name="lotSizeUnit" defaultValue={val("lotSizeUnit")} className="rt-field" aria-label="Lot size unit">
          <option value="">Lot size unit</option>
          <option value="acres">Acres</option>
          <option value="sq_ft">Sq ft</option>
        </select>
        {deskAdmin ? <input name="group" defaultValue={val("group")} placeholder="Group" className="rt-field" aria-label="Group" /> : null}
        <input name="from" defaultValue={val("from")} placeholder="From YYYY-MM-DD" className="rt-field" aria-label="From date" />
        <input name="to" defaultValue={val("to")} placeholder="To YYYY-MM-DD" className="rt-field" aria-label="To date" />
        <div className="flex gap-2">
          <button type="submit" className="rt-btn">
            Search
          </button>
          <Link href={`/realty/search?kind=${tab}`} className="rt-chip self-center">
            Clear
          </Link>
        </div>
      </form>

      {error ? <p className="rt-notice rt-notice-error mt-6">{error}</p> : null}
      {place ? (
        <p className="rt-muted mt-6 text-sm">
          Area read as {place.name}
          {place.region ? ` (${place.region})` : ""}, including places inside it.
        </p>
      ) : null}
      {photos.overCap ? <Notice tone="warn">Listing photo storage is full (2 GB). New photos are not saved until older ones are removed.</Notice> : null}

      {found ? (
        <>
          <p className="rt-muted mt-6 text-sm">
            {found.window.total} match{found.window.total === 1 ? "" : "es"}
          </p>
          <div className="rt-table-wrap mt-3">
            <table className="w-full text-sm">
              <thead className="rt-thead text-left">
                <tr>
                  <th className="px-2 py-2">Last seen</th>
                  <th className="px-2 py-2">Seen</th>
                  {deskAdmin ? <th className="px-2 py-2">Group(s)</th> : null}
                  <th className="px-2 py-2">Sender</th>
                  <th className="px-2 py-2">Phone</th>
                  <th className="px-2 py-2">Area / development</th>
                  <th className="px-2 py-2">Type</th>
                  <th className="px-2 py-2">Sale / rent</th>
                  <th className="px-2 py-2">Beds</th>
                  <th className="px-2 py-2">Size</th>
                  <th className="px-2 py-2">Price</th>
                  <th className="px-2 py-2">Text</th>
                </tr>
              </thead>
              <tbody>
                {found.rows.map((r) => (
                  <ResultRows key={r.id} r={r} tab={tab} owner={deskAdmin} teacher={teacher} photos={photos} columns={columns} places={places} />
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar path="/realty/search" raw={raw} window={found.window} />
        </>
      ) : null}
    </main>
  );
}

/** Sq ft with a thousands separator, or acres from one acre up (1.2 acres, 2 acres). */
const sqftText = (n: number) => `${Math.round(n).toLocaleString("en-US")} sq ft`;
const acresText = (n: number) => {
  const a = n / SQFT_PER_ACRE;
  const text = a >= 10 ? String(Math.round(a)) : String(Math.round(a * 100) / 100);
  return `${text} ${text === "1" ? "acre" : "acres"}`;
};
const lotText = (n: number) => (n >= SQFT_PER_ACRE ? acresText(n) : sqftText(n));

/** A stated size as text: a single figure, a range, or "up to" for a maximum alone; null when none is stated. */
function sizeRange(lo: number | null, hi: number | null, fmt: (n: number) => string): string | null {
  if (lo == null && hi == null) return null;
  if (lo == null) return `up to ${fmt(hi!)}`;
  if (hi == null || hi === lo) return fmt(lo);
  return `${fmt(lo)}–${fmt(hi)}`;
}

/** Floor and lot size on one line: "2,000 sq ft · lot 1.2 acres"; "" when the post states neither. */
function sizeLine(r: SearchRow): string {
  const floor = sizeRange(r.floorSqftMin ?? null, r.floorSqftMax ?? null, sqftText);
  const lot = sizeRange(r.lotSqftMin ?? null, r.lotSqftMax ?? null, lotText);
  return [floor, lot ? `lot ${lot}` : null].filter(Boolean).join(" · ");
}

function ResultRows({ r, tab, owner, teacher, photos, columns, places }: { r: SearchRow; tab: Tab; owner: boolean; teacher: boolean; photos: PhotoIndex; columns: number; places: PlaceIndex | null }) {
  const place = [r.area, r.development].filter(Boolean).join(" / ");
  const where = rowPlaceOf(places, r);
  const furnished = furnishedCodeOf(r.notes, r.originalText);
  const furnishedLabel = furnished ? FURNISHING_LABELS[FURNISHED_KIND[furnished]] : null;
  const size = sizeLine(r);
  const post = r.messageIds[0] ? `/realty/posts/${requestIdOf(r.messageIds[0])}` : null;
  const hashes = [...new Set(r.messageIds.flatMap((m) => photos.photos.get(m) ?? []))].slice(0, 3);
  const sameAs = r.messageIds.flatMap((m) => photos.links.get(m) ?? []).find((m) => !r.messageIds.includes(m));
  // The owner's explanation and the original text are the owners' (as on the agent search); staff see the parsed fields and a link.
  const explained = owner && r.explanation ? <p className="rt-muted py-1 text-xs">Explained {r.explainedAt ? dateAst(r.explainedAt) : ""}: {r.explanation}</p> : null;
  return (
    <>
      <tr className="rt-row align-top">
        <td className="px-2 py-2 whitespace-nowrap">{dateAst(r.lastSentAt)}</td>
        <td className="px-2 py-2">×{r.timesSeen}</td>
        {owner ? <td className="px-2 py-2">{r.groups.join(", ")}</td> : null}
        <td className="px-2 py-2">{r.senderName ?? ""}</td>
        <td className="px-2 py-2 whitespace-nowrap">{r.senderPhone}</td>
        <td className="px-2 py-2">
          {place}
          {where.place ? (
            <span className="rt-muted block text-xs">
              {where.place}
              {where.region ? ` · ${where.region}` : ""}
            </span>
          ) : null}
        </td>
        <td className="px-2 py-2">
          {r.type ?? ""}
          {furnishedLabel ? <span className="rt-muted block text-xs">{furnishedLabel}</span> : null}
        </td>
        <td className="px-2 py-2">{r.listingType ?? ""}</td>
        <td className="px-2 py-2">{r.beds ?? ""}</td>
        <td className="px-2 py-2 whitespace-nowrap">
          {size}
          {r.sizeUnconfirmed ? <span className="rt-chip ml-1">Size unconfirmed</span> : null}
        </td>
        <td className="px-2 py-2 whitespace-nowrap">{money(r)}</td>
        <td className="px-2 py-2">
          {post ? (
            <Link href={post} className="rt-link">
              {owner ? snippet(r.originalText) : "View post"}
            </Link>
          ) : owner ? (
            snippet(r.originalText)
          ) : null}
          <PhotoThumbs hashes={hashes} />
          {sameAs ? (
            <Link href={`/realty/posts/${requestIdOf(sameAs)}`} className="rt-link block pt-1 text-xs">
              Same photos as another post
            </Link>
          ) : null}
        </td>
      </tr>
      {tab === "vague" ? (
        explained || teacher ? (
          <tr className="rt-row">
            <td colSpan={columns} className="px-2">
              {explained}
              {teacher ? (
                <Link href="/realty/learn" className="rt-link py-1 text-xs">
                  Teach
                </Link>
              ) : null}
            </td>
          </tr>
        ) : null
      ) : explained ? (
        <tr className="rt-row">
          <td colSpan={columns} className="px-2">
            {explained}
          </td>
        </tr>
      ) : null}
    </>
  );
}
