import type { Agent } from "./agents.ts";
import type { CrmContact } from "./dedupe.ts";
import type { CrmWrite, Proposal } from "./proposals.ts";
import { runtimeEnv } from "./flow/env.ts";

/**
 * The 1on1 CRM (Supabase project behind 1on1realtors.com) for the CLI tools, over its REST API, signed
 * in as the bot login so the CRM's row-level security decides what it sees. Same settings as
 * lib/server/realty-crm.ts (ONEON1_CRM_URL, ONEON1_CRM_ANON_KEY, ONEON1_CRM_BOT_EMAIL,
 * ONEON1_CRM_BOT_PASSWORD). Never the service-role key. Nothing here prints a key, password or token.
 *
 * Writes: only approved proposals, only with ONEON1_CRM_WRITES=1, only to contact_submissions and
 * crm_tasks (the two tables a lead or a to-do lands in), one row each, and never the same proposal twice
 * (the caller keeps the ledger). Everything else is reads.
 */

type Env = { url: string; anon: string; email: string; password: string };

export function crmEnv(env: Record<string, string | undefined> = runtimeEnv()): Env | null {
  const url = env.ONEON1_CRM_URL?.trim().replace(/\/+$/, "");
  const anon = env.ONEON1_CRM_ANON_KEY?.trim();
  const email = env.ONEON1_CRM_BOT_EMAIL?.trim();
  const password = env.ONEON1_CRM_BOT_PASSWORD ?? "";
  if (!url || !anon || !email || !password || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) return null;
  return { url, anon, email, password };
}

export const writesOn = (env: Record<string, string | undefined> = runtimeEnv()) => env.ONEON1_CRM_WRITES === "1";

export class Crm {
  private e: Env;
  private session: { token: string; until: number } | null = null;
  /** A sign-in in flight, shared by reads that start together, so parallel reads sign in once. */
  private signingIn: Promise<string> | null = null;
  private fetcher: typeof fetch;

  /** clientDemand's column tiers: when each (the plain list excepted) is tried again after the CRM refused it (ms; 0: try now). */
  private clientRetryAt = [0, 0];
  private readonly now: () => number;

  constructor(e: Env, fetcher: typeof fetch = fetch, now: () => number = Date.now) {
    this.e = e;
    this.fetcher = fetcher;
    this.now = now;
  }

  /** The bot's session token: reused until a minute before it expires, then a fresh sign-in. */
  private async token(): Promise<string> {
    if (this.session && this.session.until > Date.now() + 60_000) return this.session.token;
    if (!this.signingIn) {
      this.signingIn = this.signIn().finally(() => {
        this.signingIn = null;
      });
    }
    return this.signingIn;
  }

  private async signIn(): Promise<string> {
    const r = await this.fetcher(`${this.e.url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: this.e.anon, "content-type": "application/json" },
      body: JSON.stringify({ email: this.e.email, password: this.e.password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`couldn't sign in to the 1on1 CRM (${r.status})`);
    const j = (await r.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new Error("the 1on1 CRM gave no session");
    this.session = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return this.session.token;
  }

  async read(table: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const r = await this.fetcher(`${this.e.url}/rest/v1/${table}?${new URLSearchParams(params)}`, {
      headers: { apikey: this.e.anon, authorization: `Bearer ${await this.token()}`, accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw new Error(`the 1on1 CRM refused ${table} (${r.status})`);
    return (await r.json()) as Record<string, unknown>[];
  }

  /** Every page of a table (PostgREST caps a response; 1,000 rows a page). */
  async readAll(table: string, select: string, filter: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let off = 0; off < 20_000; off += 1000) {
      const rows = await this.read(table, { select, ...filter, order: "id.asc", limit: "1000", offset: String(off) });
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  }

  async agents(): Promise<Agent[]> {
    const rows = await this.readAll("agents", "id,name,email,phone");
    return rows.map((r) => ({ id: Number(r.id), name: String(r.name ?? ""), email: (r.email as string) ?? null, phone: (r.phone as string) ?? null }));
  }

  /**
   * Everyone the CRM already knows, for dedupe. A table the bot login can't read (crm_clients without
   * super admin or the read-only view: docs/1on1-crm-readonly.sql) is skipped and named in `missing`.
   */
  async contacts(): Promise<{ contacts: CrmContact[]; missing: string[] }> {
    const contacts: CrmContact[] = [];
    const missing: string[] = [];
    const take = async (table: CrmContact["table"], source: string, agentCol: string, filter: Record<string, string> = {}) => {
      try {
        const rows = await this.readAll(source, `id,name,email,phone,${agentCol}`, filter);
        for (const r of rows) {
          contacts.push({ table, id: String(r.id), name: (r.name as string) ?? null, email: (r.email as string) ?? null, phone: (r.phone as string) ?? null, agentId: r[agentCol] == null ? null : Number(r[agentCol]) });
        }
      } catch {
        missing.push(source);
      }
    };
    // The read-only view first (if it was added), else the table itself (works only as super admin).
    await take("crm_clients", "bops_crm_clients", "agent_id");
    if (missing.includes("bops_crm_clients")) {
      missing.splice(missing.indexOf("bops_crm_clients"), 1);
      await take("crm_clients", "crm_clients", "agent_id");
    }
    await take("contact_submissions", "contact_submissions", "assigned_agent_id", { deleted_at: "is.null" });
    await take("property_inquiries", "property_inquiries", "assigned_agent_id", { deleted_at: "is.null" });
    return { contacts, missing };
  }

  /**
   * The buyers and tenants for the vendor matching (automatch-vendor.ts): the read-only view only. A failed read throws; there is no
   * fallback to crm_clients, which RLS would empty for the bot login (an empty list would look like no buyers). Only the columns
   * CLIENT_DEMAND_COLUMNS names are read, never notes, contact details or requirement text.
   */
  async clientDemand(): Promise<CrmClientDemand[]> {
    return (await this.readClientTiers()).map(demandOf);
  }

  /**
   * The view's rows in the richest column tier the CRM accepts: the new size columns with square_feet_min, then square_feet_min alone,
   * then the plain list (always the last try). A tier the CRM refuses is skipped for COLUMN_RETRY_MS, then tried again, so a CRM
   * without the size columns reads as it did before. A failure that isn't about the columns (sign-in, network) comes back on the plain
   * read too, and throws from there.
   */
  private async readClientTiers(): Promise<Record<string, unknown>[]> {
    const tiers = [
      [CLIENT_DEMAND_COLUMNS, ...CLIENT_SIZE_COLUMNS, CLIENT_LEGACY_SIZE_COLUMN].join(","),
      [CLIENT_DEMAND_COLUMNS, CLIENT_LEGACY_SIZE_COLUMN].join(","),
      CLIENT_DEMAND_COLUMNS,
    ];
    for (let i = 0; i < tiers.length - 1; i++) {
      if (this.now() < this.clientRetryAt[i]) continue;
      try {
        return await this.readAll("bops_crm_clients", tiers[i]);
      } catch {
        this.clientRetryAt[i] = this.now() + COLUMN_RETRY_MS;
      }
    }
    return this.readAll("bops_crm_clients", tiers[tiers.length - 1]);
  }

  /** One approved proposal's row. Refuses unless ONEON1_CRM_WRITES=1 and the proposal is approved and unblocked. */
  async apply(p: Proposal, env: Record<string, string | undefined> = runtimeEnv()): Promise<string> {
    if (!writesOn(env)) throw new Error("CRM writes are off (ONEON1_CRM_WRITES isn't 1)");
    if (!p.approved) throw new Error(`proposal ${p.id} isn't approved`);
    if (p.blockers.length) throw new Error(`proposal ${p.id} is blocked: ${p.blockers.join("; ")}`);
    const w = checkWrite(p.write);
    const r = await this.fetcher(`${this.e.url}/rest/v1/${w.table}`, {
      method: "POST",
      headers: { apikey: this.e.anon, authorization: `Bearer ${await this.token()}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify(w.row),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw new Error(`the 1on1 CRM refused the ${w.table} row (${r.status})`);
    const [row] = (await r.json()) as { id?: unknown }[];
    return String(row?.id ?? "");
  }
}

/** A buyer or tenant on the CRM, as the vendor matching reads one. preferredLocations is the raw jsonb array (objects or strings). */
export type CrmClientDemand = {
  id: string;
  agentId: number | null;
  name: string | null;
  status: string | null;
  isPurchaser: boolean;
  isVendor: boolean;
  listingType: string | null;
  budgetMin: number | null;
  budgetMax: number | null;
  budgetCurrency: string | null;
  bedroomsMin: number | null;
  /** The most beds of a range (null for a single figure). */
  bedroomsMax: number | null;
  /** Not read from the view (it has no such column): null for live rows. Kept for matching rows injected in tests. */
  bathroomsMin?: number | null;
  preferredLocations: unknown[];
  propertyTypes: string[];
  updatedAt: string | null;
  /** The client's size requirements (CRM draft PR #62; absent or null when the CRM hasn't got the columns). See clientSizeAsk in size-gate.ts. */
  sizeMin?: number | null;
  sizeMax?: number | null;
  sizeUnit?: "sq_ft" | "acres" | null;
  sizeAreaType?: "floor" | "land" | null;
  sizeFlexible?: boolean;
  /** The staff user who confirmed the client can go smaller: a uuid, never shown as a name. */
  sizeFlexibleBy?: string | null;
  sizeFlexibleAt?: string | null;
  /** The legacy minimum floor area (square_feet_min, integer sq ft). */
  squareFeetMin?: number | null;
};

const CLIENT_DEMAND_COLUMNS = "id,agent_id,name,status,is_purchaser,is_vendor,listing_type,budget_min,budget_max,budget_currency,bedrooms_min,bedrooms_max,preferred_locations,property_types,updated_at";
/**
 * The client size columns, read in the first tier only (CRM draft PR #62, docs/size-requirements.md, not merged: the CRM may refuse
 * them, and clientDemand falls back). CLIENT_LEGACY_SIZE_COLUMN is the old minimum floor area, unchanged, read in the second tier too.
 */
export const CLIENT_SIZE_COLUMNS = ["size_min", "size_max", "size_unit", "size_area_type", "size_flexible", "size_flexible_confirmed_by", "size_flexible_confirmed_at"];
const CLIENT_LEGACY_SIZE_COLUMN = "square_feet_min";
/** A refused column tier is tried again this long after the CRM refused it. */
const COLUMN_RETRY_MS = 10 * 60_000;

/** A CRM row as a CrmClientDemand. Numbers that PostgREST sends as text are read as numbers; anything else is null. */
export function demandOf(r: Record<string, unknown>): CrmClientDemand {
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: String(r.id),
    agentId: r.agent_id == null ? null : Number(r.agent_id),
    name: (r.name as string) ?? null,
    status: (r.status as string) ?? null,
    isPurchaser: r.is_purchaser === true,
    isVendor: r.is_vendor === true,
    listingType: (r.listing_type as string) ?? null,
    budgetMin: figureOrNull(r.budget_min),
    budgetMax: figureOrNull(r.budget_max),
    budgetCurrency: (r.budget_currency as string) ?? null,
    bedroomsMin: figureOrNull(r.bedrooms_min),
    bedroomsMax: figureOrNull(r.bedrooms_max),
    preferredLocations: Array.isArray(r.preferred_locations) ? r.preferred_locations : [],
    propertyTypes: Array.isArray(r.property_types) ? r.property_types.filter((t): t is string => typeof t === "string") : [],
    updatedAt: (r.updated_at as string) ?? null,
    sizeMin: numberOrNull(r.size_min),
    sizeMax: numberOrNull(r.size_max),
    sizeUnit: r.size_unit === "sq_ft" || r.size_unit === "acres" ? r.size_unit : null,
    sizeAreaType: r.size_area_type === "floor" || r.size_area_type === "land" ? r.size_area_type : null,
    sizeFlexible: r.size_flexible === true,
    sizeFlexibleBy: text(r.size_flexible_confirmed_by),
    sizeFlexibleAt: text(r.size_flexible_confirmed_at),
    squareFeetMin: numberOrNull(r.square_feet_min),
  };
}

/**
 * A budget or bedroom figure a client really asked for: more than zero. The CRM stores 0 and negatives for "no figure" (prod has a
 * budget_max of 0 and bedrooms_min of 0, -1 and -2), and read as figures they say "nothing costs this little" and "at most 1 bedroom".
 */
function figureOrNull(v: unknown): number | null {
  const n = numberOrNull(v);
  return n != null && n > 0 ? n : null;
}

function numberOrNull(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/** Only the two tables and the columns this tool proposes; anything else in an edited proposals.json is refused. */
export function checkWrite(w: CrmWrite | null): CrmWrite {
  if (!w) throw new Error("nothing to write");
  const allowed: Record<string, string[]> = {
    contact_submissions: ["name", "email", "phone", "message", "status", "notes"],
    crm_tasks: ["title", "message", "assignee_agent_id", "priority", "status", "due_date"],
  };
  const cols = allowed[w.table];
  if (!cols) throw new Error(`writing to ${w.table} isn't allowed`);
  const extra = Object.keys(w.row).filter((k) => !cols.includes(k));
  if (extra.length) throw new Error(`unexpected columns for ${w.table}: ${extra.join(", ")}`);
  if (w.table === "crm_tasks" && typeof w.row.assignee_agent_id !== "number") throw new Error("a CRM task needs an agent");
  if (w.table === "contact_submissions" && !w.row.email) throw new Error("a contact row needs an email");
  return w;
}
