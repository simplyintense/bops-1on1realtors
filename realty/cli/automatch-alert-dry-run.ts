import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  countsLine,
  diffLines,
  diffSnapshots,
  exitCodeOf,
  parseSnapshot,
  snapshotOf,
  type DryRunRow,
} from "../flow/automatch-alert-dry-run.ts";
import { automatchRun } from "../node/automatch.ts";
import { argValue, searchRoot } from "./search-args.ts";

/**
 * The Auto-Match alert dry run: run it before any data-flag flip (DESK_CONTROLLED_PLACES, ...) or bulk CRM re-tag. Read only: it
 * sends nothing and writes to no alert store. Its only write is the snapshot file you name.
 *   npm run realty:automatch-alert-dry-run -- --snapshot before.json
 *   DESK_CONTROLLED_PLACES=1 npm run realty:automatch-alert-dry-run -- --diff before.json
 *   npm run realty:automatch-alert-dry-run -- --root DIR            (another store root, with either mode)
 * --snapshot writes the counts and the would-alert set (strong, not held by the size gate, not our agent's own ask), keyed
 * requestId|CRM listing id. --diff runs again with the process env (so an override is just the env you set), prints the counts
 * before and after and the would-alert pairs that are new and dropped, one line each, and exits 2 when there are new pairs.
 * It never prints a phone number, an email, a sender's name or message text, nor an env value. It refuses to overwrite a snapshot,
 * and it stops without writing when the CRM isn't read (an empty run would look like every pair dropped).
 */

const USAGE = "usage: automatch-alert-dry-run (--snapshot <file> | --diff <file>) [--root DIR]";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const snapshotPath = argValue("snapshot", argv);
  const diffPath = argValue("diff", argv);
  if (Boolean(snapshotPath) === Boolean(diffPath)) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  // The before snapshot is read first, so a wrong file stops the run before the matching.
  const before = diffPath ? parseSnapshot(JSON.parse(readFileSync(diffPath, "utf8"))) : null;

  const run = await automatchRun({ root: searchRoot(argv) });
  if (run.result.crmText) {
    console.error(`Automatch alert dry run stopped: the CRM was not read (${run.result.crmText}). Nothing written.`);
    process.exitCode = 1;
    return;
  }
  const rows = run.result.pairs as DryRunRow[];
  const after = snapshotOf(rows, { strong: run.result.strong, fair: run.result.fair }, new Date().toISOString());

  if (snapshotPath) {
    try {
      writeFileSync(snapshotPath, `${JSON.stringify(after, null, 2)}\n`, { flag: "wx" });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${snapshotPath} exists; pick a new file (a snapshot is never overwritten)`);
      throw err;
    }
    console.log("1on1 CRM Automatch · alert dry run · read only, nothing sent, nothing written except this snapshot");
    console.log(`Snapshot: ${countsLine(after.counts)}`);
    console.log(`Would-alert pairs written: ${after.wouldAlert.length}`);
    return;
  }

  if (!before) throw new Error(USAGE);
  const d = diffSnapshots(before, after);
  console.log("1on1 CRM Automatch · alert dry run diff · read only, nothing sent, nothing written");
  for (const line of diffLines(d)) console.log(line);
  process.exitCode = exitCodeOf(d);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(`Automatch alert dry run failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
