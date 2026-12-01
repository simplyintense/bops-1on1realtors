import assert from "node:assert/strict";
import test from "node:test";
import { GATE_COOKIE, deskAdminAllowed, gateConfig, gateVerdict, makeSession, ownerAllowed, teachAllowed } from "../../lib/gate.ts";
import { deskAdminAccess, ownerAccess } from "../node/periskope-intake.ts";
import { visibleDeskLinks } from "../../app/realty/sidebar-model.ts";
import { visibleStaffPages } from "../../app/realty/staff-pages.ts";

/**
 * Desk admins (BOPS_TEACH_EMAILS plus owners) may use every AI Desk sidebar section and its gated actions.
 * Bot Workspace stays owner-only. Invented addresses only.
 */

const TEACHER = "teacher@1on1.example";
const OWNER = "owner@1on1.example";
const AGENT = "agent@1on1.example";
const GATE = {
  BOPS_LOGIN_GATE: "google",
  BOPS_GATE_SECRET: "x".repeat(40),
  BOPS_ALLOWED_EMAILS: "@1on1.example",
  GOOGLE_OAUTH_CLIENT_ID: "id",
  GOOGLE_OAUTH_CLIENT_SECRET: "secret",
  BOPS_PUBLIC_URL: "https://bops.example",
  BOPS_OWNER_EMAILS: OWNER,
  BOPS_TEACH_EMAILS: TEACHER,
};
const cfg = gateConfig(GATE);
if (!cfg || cfg === "misconfigured") throw new Error("test config");

const DESK_PAGES = [
  "/realty/desk",
  "/realty/search",
  "/realty/market",
  "/realty/automatch",
  "/realty/automatch/how-it-scores",
  "/realty/posts",
  "/realty/digest",
  "/realty/alerts",
  "/realty/learn",
] as const;

const DESK_ACTIONS: ReadonlyArray<readonly [string, string]> = [
  ["/api/realty/search", "GET"],
  ["/api/realty/search/export", "GET"],
  ["/api/realty/automatch-alert", "GET"],
  ["/api/realty/automatch-alert", "POST"],
  ["/api/realty/replay", "POST"],
  ["/api/realty/admin-digest", "GET"],
  ["/api/realty/posts", "GET"],
  ["/api/realty/posts/3fa9c2d1e8b74f60a1b2c3d4", "GET"],
  ["/api/realty/learn/reason-review", "POST"],
  ["/api/realty/learn", "POST"],
  ["/api/realty/learn/questions", "POST"],
  ["/api/realty/learn/area", "POST"],
  ["/api/realty/learn/ignore", "POST"],
  ["/api/realty/learn/taught", "PATCH"],
  ["/api/realty/learn/taught", "DELETE"],
  ["/api/realty/match-status", "POST"],
  ["/api/realty/not-a-lead", "POST"],
];

const WORKSPACE = ["/", "/api/state", "/api/auth/status", "/api/chats", "/api/bots", "/api/vault"] as const;

test("deskAdminAllowed: a listed teacher or an owner, not an agent; case-insensitive; comma-separated", () => {
  assert.equal(deskAdminAllowed(TEACHER, GATE), true);
  assert.equal(deskAdminAllowed("TEACHER@1on1.example", GATE), true);
  assert.equal(deskAdminAllowed(OWNER, GATE), true);
  assert.equal(deskAdminAllowed(AGENT, GATE), false);
  assert.equal(deskAdminAllowed(null, GATE), false);
  assert.equal(ownerAllowed(TEACHER, GATE), false, "a teacher is not an owner");
  assert.equal(teachAllowed(OWNER, GATE), false, "an owner is not a teacher unless listed");
  assert.equal(deskAdminAllowed(OWNER, { ...GATE, BOPS_TEACH_EMAILS: `${TEACHER}, ${OWNER}` }), true);
});

test("deskAdminAllowed: with the gate off, anyone may, as ownerAllowed; a misconfigured gate says no", () => {
  assert.equal(deskAdminAllowed(null, {}), true, "gate off");
  assert.equal(deskAdminAllowed(TEACHER, { ...GATE, BOPS_GATE_SECRET: "short" }), false);
});

test("deskAdminAccess: the teacher and the owner pass; an agent is 403; signed out is 401", async () => {
  const req = async (email: string | null) =>
    new Request("https://bops.example/api/realty/search", { headers: email ? { cookie: `${GATE_COOKIE}=${await makeSession(email, cfg)}` } : {} });
  assert.equal(await deskAdminAccess(await req(TEACHER), GATE), null);
  assert.equal(await deskAdminAccess(await req(OWNER), GATE), null);
  assert.equal((await deskAdminAccess(await req(AGENT), GATE))?.status, 403);
  assert.equal((await deskAdminAccess(await req(null), GATE))?.status, 401);
  assert.equal((await ownerAccess(await req(TEACHER), GATE))?.status, 403, "ownerAccess stays owners only");
});

test("a teach-list user passes every AI Desk section and its actions, and fails Bot Workspace", async () => {
  const email = TEACHER;
  for (const path of DESK_PAGES) {
    assert.equal(gateVerdict({ path, method: "GET", email, env: GATE }), "pass", `GET ${path}`);
  }
  for (const [path, method] of DESK_ACTIONS) {
    assert.equal(gateVerdict({ path, method, email, env: GATE }), "pass", `${method} ${path}`);
  }
  assert.equal(gateVerdict({ path: "/", method: "GET", email, env: GATE }), "desk", "Bot Workspace page");
  assert.equal(gateVerdict({ path: "/", method: "HEAD", email, env: GATE }), "desk");
  for (const path of WORKSPACE.slice(1)) {
    assert.equal(gateVerdict({ path, method: "GET", email, env: GATE }), "forbidden", `GET ${path}`);
    assert.equal(gateVerdict({ path, method: "POST", email, env: GATE }), "forbidden", `POST ${path}`);
  }
  const agent = AGENT;
  assert.equal(gateVerdict({ path: "/realty/automatch/how-it-scores", method: "GET", email: agent, env: GATE }), "desk");
  assert.equal(gateVerdict({ path: "/api/realty/search", method: "GET", email: agent, env: GATE }), "forbidden");
  assert.equal(gateVerdict({ path: "/api/realty/learn/reason-review", method: "POST", email: agent, env: GATE }), "forbidden");
});

test("the sidebar and top nav show a teacher every AI Desk section, including How it scores, and never Bot Workspace", () => {
  const teacherPages = visibleStaffPages({ owner: false, teacher: true });
  const ownerPages = visibleStaffPages({ owner: true, teacher: false });
  const agentPages = visibleStaffPages({ owner: false, teacher: false });
  assert.deepEqual(teacherPages.map((p) => p.href), [...DESK_PAGES]);
  assert.deepEqual(teacherPages.map((p) => p.href), ownerPages.map((p) => p.href));
  assert.ok(!agentPages.some((p) => p.href === "/realty/automatch/how-it-scores"));
  assert.ok(visibleDeskLinks(true).some((l) => l.href === "/realty/automatch/how-it-scores"));
  assert.ok(!visibleDeskLinks(false).some((l) => l.href === "/realty/automatch/how-it-scores"));
  assert.ok(!teacherPages.some((p) => p.href === "/" || p.label === "Bot Workspace"));
});
