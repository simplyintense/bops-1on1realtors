/**
 * The Auto-Match alert dry run, pure: the would-alert set as a snapshot, and a diff of two snapshots. No I/O, nothing sent, nothing
 * written. The CLI (realty/cli/automatch-alert-dry-run.ts) runs the matching and feeds the rows in.
 *
 * A would-alert pair is a strong row that the size gate doesn't hold and that isn't one of our agents' own asks (those are tagged on
 * the page and never emailed). Each is keyed requestId|CRM listing id, the same identity the alert store records. A snapshot carries
 * no phone numbers, emails, sender names or message text: only the key, the score, the listing's id and title, the area relation and
 * the scoring reason.
 */

/** The fields the dry run reads from a matching row. AutomatchRow (node/automatch.ts) fits this structurally. */
export type DryRunRow = {
  score: number;
  band: "strong" | "fair";
  reason: string;
  /** Our agent's own ask: tagged, not emailed. */
  ourAgent?: boolean;
  areaRelation?: "same" | "nearby";
  /** The square footage gate holds the row: it's never emailed. */
  sizeHold?: unknown;
  /** The match key of the listing (used only when the CRM id is missing). */
  listingKey: string;
  ask: { id: string; postId?: string | null };
  listing: { id?: string; title: string };
};

export type SnapshotRow = {
  /** requestId|CRM listing id. */
  key: string;
  requestId: string;
  listingId: string;
  score: number;
  listingTitle: string;
  areaRelation: "same" | "nearby" | null;
  reason: string;
};

export type SnapshotCounts = {
  /** Pairs at 75 and above, after folding (the desk's count). */
  strong: number;
  /** Pairs at 50 to 74, after folding. */
  fair: number;
  /** Pairs at 50 and above that the size gate holds. */
  held: number;
  /** Strong, not held, not our agent's: the would-alert set's size. */
  emailableStrong: number;
};

export const SNAPSHOT_VERSION = 1;

export type Snapshot = {
  version: typeof SNAPSHOT_VERSION;
  takenAt: string;
  counts: SnapshotCounts;
  wouldAlert: SnapshotRow[];
};

export type SnapshotDiff = {
  before: SnapshotCounts;
  after: SnapshotCounts;
  /** Would-alert pairs in the after run that the snapshot didn't have. */
  added: SnapshotRow[];
  /** Would-alert pairs in the snapshot that the after run no longer has. */
  dropped: SnapshotRow[];
};

/** The would-alert rule: strong, not held by the size gate, not one of our agents' asks. */
export function isWouldAlert(r: DryRunRow): boolean {
  return r.band === "strong" && !r.sizeHold && !r.ourAgent;
}

/** requestId|CRM listing id. The request id falls back to the ask's id when the post id isn't known (never blank). */
export function pairKey(r: DryRunRow): string {
  return `${r.ask.postId || `ask:${r.ask.id}`}|${r.listing.id || r.listingKey}`;
}

/** The snapshot's rows: the would-alert pairs only, one per key (the first, best first, wins), sorted by key so two files diff cleanly. */
export function snapshotRows(rows: readonly DryRunRow[]): SnapshotRow[] {
  const byKey = new Map<string, SnapshotRow>();
  for (const r of rows) {
    if (!isWouldAlert(r)) continue;
    const key = pairKey(r);
    if (byKey.has(key)) continue;
    byKey.set(key, {
      key,
      requestId: r.ask.postId || `ask:${r.ask.id}`,
      listingId: r.listing.id || r.listingKey,
      score: r.score,
      listingTitle: r.listing.title,
      areaRelation: r.areaRelation ?? null,
      reason: r.reason,
    });
  }
  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The snapshot of one matching run. `totals` are the run's strong and fair counts (after folding). */
export function snapshotOf(rows: readonly DryRunRow[], totals: { strong: number; fair: number }, takenAt: string): Snapshot {
  const wouldAlert = snapshotRows(rows);
  return {
    version: SNAPSHOT_VERSION,
    takenAt,
    counts: { strong: totals.strong, fair: totals.fair, held: rows.filter((r) => !!r.sizeHold).length, emailableStrong: wouldAlert.length },
    wouldAlert,
  };
}

/** Reads a snapshot file's JSON. Throws on anything that isn't one, so a wrong file stops the runbook instead of diffing as empty. */
export function parseSnapshot(raw: unknown): Snapshot {
  const bad = (): never => {
    throw new Error("not an Auto-Match dry-run snapshot (take one with --snapshot first)");
  };
  if (!raw || typeof raw !== "object") return bad();
  const s = raw as Partial<Snapshot>;
  if (s.version !== SNAPSHOT_VERSION || typeof s.takenAt !== "string" || !s.counts || !Array.isArray(s.wouldAlert)) return bad();
  const c = s.counts;
  for (const n of [c.strong, c.fair, c.held, c.emailableStrong]) if (typeof n !== "number") return bad();
  for (const r of s.wouldAlert) if (!r || typeof r.key !== "string" || typeof r.score !== "number" || typeof r.listingTitle !== "string") return bad();
  return s as Snapshot;
}

/** The diff of two snapshots: the counts both ways, the would-alert pairs that are new, and the ones that dropped. */
export function diffSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  const was = new Set(before.wouldAlert.map((r) => r.key));
  const now = new Set(after.wouldAlert.map((r) => r.key));
  return {
    before: before.counts,
    after: after.counts,
    added: after.wouldAlert.filter((r) => !was.has(r.key)),
    dropped: before.wouldAlert.filter((r) => !now.has(r.key)),
  };
}

/** The runbook's exit code: 2 when the after run has new would-alert pairs (stop and review), else 0. Dropped pairs don't stop it. */
export function exitCodeOf(d: Pick<SnapshotDiff, "added">): 0 | 2 {
  return d.added.length > 0 ? 2 : 0;
}

/** The counts on one line. */
export function countsLine(c: SnapshotCounts): string {
  return `strong ${c.strong}, fair ${c.fair}, held ${c.held}, emailable strong ${c.emailableStrong}`;
}

/** The counts before and after, on one line: "strong 12 → 13, ...". */
export function countsDiffLine(b: SnapshotCounts, a: SnapshotCounts): string {
  const arrow = (k: keyof SnapshotCounts, label: string) => `${label} ${b[k]} → ${a[k]}`;
  return [arrow("strong", "strong"), arrow("fair", "fair"), arrow("held", "held"), arrow("emailableStrong", "emailable strong")].join(", ");
}

/** One would-alert pair, on one line. */
export function pairLine(r: SnapshotRow): string {
  return `${r.score} · ${r.key} · ${r.listingTitle} · ${r.areaRelation ?? "area relation not given"} · ${r.reason}`;
}

/** The diff as printed: the counts, then one line per new pair and one per dropped pair. */
export function diffLines(d: SnapshotDiff): string[] {
  const out = [`Counts: ${countsDiffLine(d.before, d.after)}`];
  out.push(`New would-alert pairs (${d.added.length}):`);
  if (!d.added.length) out.push("  none");
  for (const r of d.added) out.push(`  + ${pairLine(r)}`);
  out.push(`Dropped would-alert pairs (${d.dropped.length}):`);
  if (!d.dropped.length) out.push("  none");
  for (const r of d.dropped) out.push(`  - ${pairLine(r)}`);
  return out;
}
