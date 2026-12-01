import assert from "node:assert/strict";
import { test } from "node:test";
import { STAFF_PAGES, navTourId, staffMayOpen, visibleStaffPages } from "../../app/realty/staff-pages.ts";

/**
 * The staff desk's pages (app/realty/staff-pages.ts), read by the Bops home's top nav (staff-nav.tsx) and the guided tour: labels,
 * order, and which entries each viewer sees. Every AI Desk page is open to every staff member now, so the list is the same for
 * every viewer. The owner and teacher checks are the APIs' (lib/gate.ts) and the pages' own, not this list's.
 */

const labels = (viewer: { owner: boolean; teacher: boolean }) => visibleStaffPages(viewer).map((p) => p.label);
const AGENT = { owner: false, teacher: false };
const TEACHER = { owner: false, teacher: true };
const OWNER = { owner: true, teacher: false };
const OWNER_TEACHER = { owner: true, teacher: true };

const ALL_STAFF = ["Desk", "Message Search (WA)", "Online search", "Automatch", "All posts", "Digest", "Auto-Match Alert", "Teach"];
const OWNER_PAGES = ["Desk", "Message Search (WA)", "Online search", "Automatch", "How it scores", "All posts", "Digest", "Auto-Match Alert", "Teach"];

test("the AI Desk pages, in the sidebar's order, with How it scores after Automatch", () => {
  assert.deepEqual(STAFF_PAGES.map((p) => p.label), OWNER_PAGES);
  assert.deepEqual(STAFF_PAGES.map((p) => p.href), ["/realty/desk", "/realty/search", "/realty/market", "/realty/automatch", "/realty/automatch/how-it-scores", "/realty/posts", "/realty/digest", "/realty/alerts", "/realty/learn"]);
});

test("an agent sees every page except How it scores; a teacher and an owner see How it scores after Automatch", () => {
  assert.deepEqual(labels(AGENT), ALL_STAFF);
  assert.deepEqual(labels(TEACHER), OWNER_PAGES);
  assert.deepEqual(labels(OWNER), OWNER_PAGES);
  assert.deepEqual(labels(OWNER_TEACHER), OWNER_PAGES);
  assert.deepEqual(visibleStaffPages(TEACHER), visibleStaffPages(OWNER));
  assert.deepEqual(visibleStaffPages(OWNER), visibleStaffPages(OWNER_TEACHER));
});

test("How it scores is the only owner-only entry; nothing is teacher-only", () => {
  for (const p of STAFF_PAGES) {
    assert.equal(p.ownerOnly, p.href === "/realty/automatch/how-it-scores", p.label);
    assert.equal(p.teacherOnly, false, p.label);
  }
});

test("Bot Workspace is in no top nav: not for an agent, a teacher or an owner, and no entry points at the root", () => {
  for (const viewer of [AGENT, TEACHER, OWNER, OWNER_TEACHER]) {
    assert.ok(!visibleStaffPages(viewer).some((p) => p.label === "Bot Workspace" || p.href === "/"), JSON.stringify(viewer));
  }
  assert.ok(!STAFF_PAGES.some((p) => p.label === "Bot Workspace" || p.href === "/"));
});

test("Message Search (WA) is the renamed Supply & Demand / Market Search page: same URL, for every staff member, no owner flag", () => {
  const entry = STAFF_PAGES.find((p) => p.href === "/realty/search");
  assert.equal(entry?.label, "Message Search (WA)");
  assert.equal(entry?.ownerOnly, false);
  assert.equal(entry?.teacherOnly, false);
  assert.ok(labels(AGENT).includes("Message Search (WA)"));
  assert.ok(!STAFF_PAGES.some((p) => p.label === "Supply & Demand" || p.label === "Market Search"), "the old labels are gone");
});

test("the CRM's public site is not in the desk's list: it is a sidebar link to the CRM, same tab", () => {
  assert.ok(!STAFF_PAGES.some((p) => p.label === "Public site"));
  assert.ok(!STAFF_PAGES.some((p) => "external" in p), "no external entries in the desk's list");
});

test("the access rule for Message Search (WA) and a stored post: any signed-in staff, and owners; nobody else", () => {
  assert.equal(staffMayOpen({ staff: true, owner: false }), true, "an agent");
  assert.equal(staffMayOpen({ staff: false, owner: true }), true, "an owner");
  assert.equal(staffMayOpen({ staff: false, owner: false }), false, "neither");
});

test("the data-tour ids: each nav entry's id is its last path segment; the root keeps its nav-home id", () => {
  assert.equal(navTourId("/realty/desk"), "nav-desk");
  assert.equal(navTourId("/realty/search"), "nav-search");
  assert.equal(navTourId("/realty/learn"), "nav-learn");
  assert.equal(navTourId("/"), "nav-home");
});

test("no label names the app, the database, the intake or a chat group (case-insensitive)", () => {
  const banned = ["bops", "periskope", "fly", "supabase", "whatsapp"];
  for (const p of STAFF_PAGES) {
    for (const word of banned) assert.ok(!p.label.toLowerCase().includes(word), `"${p.label}" has "${word}"`);
  }
});
