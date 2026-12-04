import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryAreaResolver } from "../flow/areas.ts";
import { OFFICE_TO } from "../flow/automatch-alert.ts";
import type { CrmReadiness, CrmSeam, SeamAgent } from "../flow/crm-seam.ts";
import type { FlowAgent, Listing } from "../flow/source.ts";
import { Crm, crmEnv } from "../crm.ts";
import { LiveCrmSource } from "../flow/live-crm.ts";
import { liveCrmSeam } from "../flow/crm-seam.ts";
import { CRM_HELD_MESSAGE, loadAutoMatchAlerts, syncAutoMatchAlerts } from "../node/automatch-alert.ts";
import type { SendFetch } from "../node/automatch-alert-resend.ts";
import { PeriskopeStore, requestIdOf } from "../node/periskope-store.ts";

/**
 * Auto-Match alerts fail closed when the CRM wasn't fully read (realty/node/automatch-alert.ts). An incomplete run sends nothing and
 * writes nothing to the sent log; the next complete run sends each pair once, to the holding agent. Invented people, listings,
 * 555 numbers and example domains only. The seam is a fake, the transport is a recording fake fetch: nothing reaches a network.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const DANA = "dana@1on1.example"; // agent 7: holds the listing below
const HOLDER_ID = 7;
const FAKE_KEY = "re_test_fake_key_only";
/** Sending on, with sendExisting so a first live run sends (no baseline needed). Only the fake key. */
const LIVE_ENV = { AUTOMATCH_ALERT_ENABLED: "1", AUTOMATCH_ALERT_SEND_EXISTING: "1", RESEND_API_KEY: FAKE_KEY };

const AREAS = new MemoryAreaResolver([{ name: "Westmoorings", region: "North West" as const, neighbours: [] as string[] }]);
const AGENTS: SeamAgent[] = [
  { id: HOLDER_ID, name: "Dana Holder", email: DANA, phone: null },
  { id: 8, name: "Eve Tester", email: "eve@1on1.example", phone: null },
];
const LISTING = (over: Partial<Listing> = {}): Listing => ({
  id: "dana-flat",
  title: "Dana flat, Westmoorings",
  listingType: "rent",
  area: "Westmoorings",
  price: 9_000,
  currency: "TTD",
  beds: 2,
  baths: 1,
  agentId: HOLDER_ID,
  status: "active",
  url: "https://1on1realtors.com/property/dana-flat",
  propertyKind: "rental",
  ...over,
});
const HELD_LISTINGS = [LISTING()];
const UNASSIGNED_LISTINGS = [LISTING({ id: "unassigned-flat", title: "Unassigned flat, Westmoorings", url: "https://1on1realtors.com/property/unassigned-flat", agentId: 0 })];

const ASK_ID = "msg-fail-closed-1";
const REQ = requestIdOf(ASK_ID);

/** One buyer's ask for a 2 bed rental in Westmoorings up to TT$9,000: it matches the listings above. */
function seeded(): string {
  const root = mkdtempSync(join(tmpdir(), "alert-fail-closed-"));
  const demand = {
    messageId: ASK_ID,
    chatId: "chat-fail-closed@g.us",
    groupName: "Test Group A",
    sentAt: ago(1),
    category: "buyer_request",
    senderPhone: "+18685550199",
    senderName: "Test Renter",
    area: "Westmoorings",
    price: 9_000,
    currency: "TTD",
    beds: 2,
    type: "apartment",
    listingType: "rent",
    originalText: "Looking to rent a 2 bed apartment in Westmoorings, up to TT$9,000",
  };
  writeFileSync(join(root, "demand.jsonl"), JSON.stringify(demand) + "\n");
  return root;
}

/** A recording fake transport: every send's body is kept; each one succeeds. */
function recordingFetch(): { fetch: SendFetch; sent: { to: string[]; subject: string }[] } {
  const sent: { to: string[]; subject: string }[] = [];
  const fetch: SendFetch = async (_input, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}")) as { to?: string[]; subject?: string };
    sent.push({ to: body.to ?? [], subject: body.subject ?? "" });
    return new Response(JSON.stringify({ id: `test-send-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

/**
 * A fake seam whose behaviour a test can change between runs. agentsFail: agents() rejects. readiness: when given, the seam
 * reports it (the optional method); when not given, the seam has no readiness at all (counts as complete).
 */
function fakeSeam(listings: Listing[], state: { agentsFail: boolean; readiness?: CrmReadiness }, withReadiness: boolean): CrmSeam {
  const seam: CrmSeam = {
    connected: true,
    async listings() {
      return { status: "ok", listings };
    },
    async agents() {
      if (state.agentsFail) throw new Error("the agents table refused");
      return AGENTS;
    },
  };
  if (withReadiness) seam.readiness = () => state.readiness ?? { complete: true, missing: [] };
  return seam;
}

const runEnv = (root: string, seam: CrmSeam, fetch: SendFetch) => ({ env: LIVE_ENV, root, seam, areas: AREAS, now: NOW, fetch });

test("agents() rejects: the run sends nothing, writes nothing, is flagged held; the next good run sends the pair once, to the holding agent", async () => {
  const root = seeded();
  const state = { agentsFail: true };
  const { fetch, sent } = recordingFetch();

  const broken = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, false), fetch));
  assert.equal(broken.held, true, "the run is flagged held");
  assert.equal(sent.length, 0, "nothing is sent");
  assert.equal(broken.sent, 0);
  assert.equal(broken.suppressed, 0, "no suppressed rows either");
  assert.deepEqual(new PeriskopeStore(root).automatchAlertSentRows(), [], "the sent log has no new rows");
  assert.deepEqual(new PeriskopeStore(root).softAlertSentRows(), [], "no soft rows");

  const loaded = await loadAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, false), fetch));
  assert.deepEqual(loaded.crmIncomplete, ["agents"]);
  assert.equal(loaded.message, CRM_HELD_MESSAGE);
  assert.equal(loaded.alerts.length, 1, "the page still shows the match");
  assert.equal(loaded.plan.send.length + loaded.plan.suppress.length + loaded.plan.skip.length, 0, "nothing planned");

  state.agentsFail = false;
  const good = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, false), fetch));
  assert.equal("held" in good, false, "a complete run has no held flag");
  assert.equal(good.sent, 1);
  assert.deepEqual(sent.map((s) => s.to), [[DANA]], "sent once, to the holding agent, not the office");
  assert.equal(new PeriskopeStore(root).automatchAlertSentRows().filter((r) => r.kind === "sent").length, 1);

  const again = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, false), fetch));
  assert.equal(again.sent, 0, "a third run does not send it again");
  assert.equal(sent.length, 1);
});

test("a seam whose readiness reports agents incomplete: same as above, and the next complete run sends once to the holder", async () => {
  const root = seeded();
  const state: { agentsFail: boolean; readiness?: CrmReadiness } = { agentsFail: false, readiness: { complete: false, missing: ["agents"] } };
  const { fetch, sent } = recordingFetch();

  const held = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.equal(held.held, true);
  assert.equal(held.sent, 0);
  assert.equal(sent.length, 0);
  assert.deepEqual(new PeriskopeStore(root).automatchAlertSentRows(), []);
  assert.deepEqual(new PeriskopeStore(root).softAlertSentRows(), []);

  state.readiness = { complete: true, missing: [] };
  const good = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.equal(good.sent, 1);
  assert.deepEqual(sent.map((s) => s.to), [[DANA]]);
  const again = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.equal(again.sent, 0);
  assert.equal(sent.length, 1, "once");
});

test("a seam whose readiness reports places incomplete (DESK_CONTROLLED_PLACES read failed): the run is held, then sends once to the holder", async () => {
  const root = seeded();
  const state: { agentsFail: boolean; readiness?: CrmReadiness } = { agentsFail: false, readiness: { complete: false, missing: ["places"] } };
  const { fetch, sent } = recordingFetch();

  const held = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.equal(held.held, true);
  assert.equal(sent.length, 0);
  assert.deepEqual(new PeriskopeStore(root).automatchAlertSentRows(), []);
  const loaded = await loadAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.deepEqual(loaded.crmIncomplete, ["places"]);

  state.readiness = { complete: true, missing: [] };
  const good = await syncAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, true), fetch));
  assert.equal(good.sent, 1);
  assert.deepEqual(sent.map((s) => s.to), [[DANA]]);
});

test("an unassigned listing (agentId 0) with a complete read still goes to the office, as before", async () => {
  const root = seeded();
  const state = { agentsFail: false, readiness: { complete: true, missing: [] } };
  const { fetch, sent } = recordingFetch();

  const loaded = await loadAutoMatchAlerts(runEnv(root, fakeSeam(UNASSIGNED_LISTINGS, state, true), fetch));
  assert.equal("crmIncomplete" in loaded, false, "a complete read is not held");
  assert.equal(loaded.alerts.length, 1);
  assert.equal(loaded.alerts[0].to, OFFICE_TO, "the office gets an unassigned listing");

  const good = await syncAutoMatchAlerts(runEnv(root, fakeSeam(UNASSIGNED_LISTINGS, state, true), fetch));
  assert.equal("held" in good, false);
  assert.equal(good.sent, 1);
  assert.deepEqual(sent.map((s) => s.to), [[OFFICE_TO]]);
});

test("the request id of the held match is the same one the good run sends (the pair is not renamed by a held run)", async () => {
  const root = seeded();
  const state = { agentsFail: true };
  const { fetch } = recordingFetch();
  const loaded = await loadAutoMatchAlerts(runEnv(root, fakeSeam(HELD_LISTINGS, state, false), fetch));
  assert.equal(loaded.alerts[0].requestId, REQ);
});

// LiveCrmSource.readHealth(): which tables a run couldn't read. A fake PostgREST with the refused tables answering 403.

const CRM_ENV = {
  ONEON1_CRM_URL: "https://exampleproj.supabase.co",
  ONEON1_CRM_ANON_KEY: "dummy-anon",
  ONEON1_CRM_BOT_EMAIL: "bot@example.com",
  ONEON1_CRM_BOT_PASSWORD: "dummy-password",
};
const CRM_TOKEN_URL = "https://exampleproj.supabase.co/auth/v1/token?grant_type=password";
const CRM_TABLES: Record<string, Record<string, unknown>[]> = {
  agents: [{ id: HOLDER_ID, name: "Dana Holder", email: DANA, phone: null }],
  properties: [{ id: 1, title: "Dana flat, Westmoorings", price: 9000, currency: "TTD", listing_type: "rent", bedrooms: 2, status: "active", city: "Westmoorings", deal: "rent" }],
  property_agents: [{ property_id: 1, agent_id: HOLDER_ID }],
  images: [],
  locations: [],
  listing_features: [],
  places: [{ id: 1, slug: "westmoorings", name: "Westmoorings", kind: "area", umbrella_slug: null, parent_id: null, active: true }],
  place_aliases: [],
  listing_places: [],
};

function fakeCrmFetch(refuse: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === CRM_TOKEN_URL && method === "POST") return Response.json({ access_token: "t", expires_in: 3600 });
    const u = new URL(url);
    const m = u.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (!m || method !== "GET") return new Response("nope", { status: 405 });
    const table = m[1];
    if (refuse.includes(table)) return new Response("denied", { status: 403 });
    const rows = CRM_TABLES[table] ?? [];
    const off = Number(u.searchParams.get("offset") ?? 0);
    const lim = Number(u.searchParams.get("limit") ?? 1000);
    return Response.json(rows.slice(off, off + lim));
  }) as typeof fetch;
}

test("LiveCrmSource.readHealth: complete when every table reads; agents missing when the agents read is refused", async () => {
  const complete = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch()), {});
  await complete.agents();
  await complete.listings();
  assert.deepEqual(complete.readHealth(), { complete: true, missing: [] });

  const refused = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch(["agents"])), {});
  assert.equal((await refused.agents()).length, 0, "the agents read is still a list (empty), as before");
  await refused.listings();
  assert.deepEqual(refused.readHealth(), { complete: false, missing: ["agents"] });
});

test("liveCrmSeam: an agents() that throws is reported as missing agents, and the source's health is merged in", async () => {
  const FLOW_AGENTS: FlowAgent[] = [{ id: HOLDER_ID, name: "Dana Holder", email: DANA, phone: null, areas: ["Westmoorings"], listingTypes: ["rent"] }];
  const throwing = {
    async listings(): Promise<Listing[]> {
      return HELD_LISTINGS;
    },
    async agents(): Promise<FlowAgent[]> {
      throw new Error("refused");
    },
    readHealth: () => ({ complete: true, missing: [] as string[] }),
  };
  const seam = liveCrmSeam(throwing);
  assert.deepEqual(await seam.agents(), [], "still an empty list, as before");
  assert.deepEqual(seam.readiness?.(), { complete: false, missing: ["agents"] });

  const healthy = liveCrmSeam({ ...throwing, agents: async () => FLOW_AGENTS, readHealth: () => ({ complete: false, missing: ["places"] }) });
  await healthy.agents();
  assert.deepEqual(healthy.readiness?.(), { complete: false, missing: ["places"] });
  assert.deepEqual(liveCrmSeam({ listings: throwing.listings, agents: async () => FLOW_AGENTS }).readiness?.(), { complete: true, missing: [] }, "no readHealth: complete");
});

test("LiveCrmSource.readHealth: properties and property_agents refused are named too", async () => {
  const src = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch(["properties", "property_agents"])), {});
  await src.agents();
  await src.listings();
  assert.deepEqual(src.readHealth(), { complete: false, missing: ["properties", "property_agents"] });
});

test("LiveCrmSource.readHealth: with places on, places missing when the place read fails; complete when it reads", async () => {
  const failed = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch(["places"])), { places: true });
  await failed.agents();
  await failed.listings();
  assert.deepEqual(failed.readHealth(), { complete: false, missing: ["places"] });

  const ok = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch()), { places: true });
  await ok.agents();
  await ok.listings();
  assert.deepEqual(ok.readHealth(), { complete: true, missing: [] });

  const off = new LiveCrmSource(new Crm(crmEnv(CRM_ENV)!, fakeCrmFetch(["places"])), { places: false });
  await off.agents();
  await off.listings();
  assert.deepEqual(off.readHealth(), { complete: true, missing: [] }, "places refused does not matter with the flag off");
});
