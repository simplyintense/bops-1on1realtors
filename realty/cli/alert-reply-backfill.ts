import { readFileSync } from "node:fs";
import { runtimeEnv } from "../flow/env.ts";
import { alertReplyDomain } from "../flow/automatch-alert-reply.ts";
import { alertReplyHintLabel } from "../flow/alert-reply-review.ts";
import { scrubPhones } from "../flow/match-status.ts";
import { alertReplyInputOf, alertReplySecret, type InboundReplyMail } from "../node/automatch-alert-reply.ts";
import { fileAlertReplyReview, findAlertReplyReview, pendingAlertReplyReviews } from "../node/alert-reply-review.ts";
import { fetchReceivedEmail } from "../node/automatch-alert-resend.ts";
import { dateAst } from "../node/group-posts.ts";
import { PeriskopeStore } from "../node/periskope-store.ts";
import { defaultIntakeRoot } from "../node/requests.ts";

/**
 * Agent replies to Auto-Match alerts, brought in by hand: a JSON array of received emails is read and each reply is filed as a
 * pending review on Teach. Nothing is applied as a match status. Default is a dry run that writes nothing.
 *
 *   npm run realty:alert-reply-backfill -- --file PATH            dry run: counts and one line per reply
 *   npm run realty:alert-reply-backfill -- --file PATH --apply    files the pending reviews (idempotent: a reply is filed once)
 *   npm run realty:alert-reply-backfill -- --list                 prints the pending reviews (to check an import)
 *
 * PATH holds a JSON array of { emailId?, messageId?, from, to, subject, text?, html?, createdAt? }. A row with an emailId but no
 * text or html is fetched from Resend's Received emails API, which needs RESEND_RECEIVING_API_KEY (or RESEND_API_KEY). The
 * reply flag (AUTOMATCH_ALERT_REPLY_ENABLED) is not needed here. No phone number and no secret is printed.
 */

type ImportRow = {
  emailId?: unknown;
  messageId?: unknown;
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  text?: unknown;
  html?: unknown;
  createdAt?: unknown;
};

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

function mailOfRow(r: ImportRow): InboundReplyMail {
  const to = Array.isArray(r.to) ? r.to.map(String) : text(r.to);
  return {
    emailId: text(r.emailId),
    messageId: text(r.messageId),
    createdAt: text(r.createdAt),
    from: text(r.from),
    to,
    subject: text(r.subject),
    text: text(r.text),
    html: text(r.html),
  };
}

function oneLine(s: string, max: number): string {
  const flat = scrubPhones(s).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function valueOf(argv: readonly string[], name: string): string | null {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}

function listPending(root: string): void {
  const rows = pendingAlertReplyReviews(root);
  console.log(`Pending agent replies: ${rows.length}`);
  for (const r of rows) {
    const hint = alertReplyHintLabel(r.hint) || "no outcome read";
    console.log(`${r.id} | ${dateAst(r.at)} | ${oneLine(r.from ?? "unknown sender", 60)} | ${oneLine(r.subject ?? "", 60)} | ${hint} | ${oneLine(r.note ?? "", 80)}`);
  }
}

async function importFile(file: string, apply: boolean): Promise<number> {
  const env = runtimeEnv();
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error("The file must be a JSON array of received emails.");
    return 2;
  }
  if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object")) {
    console.error("The file must be a JSON array of received emails.");
    return 2;
  }
  const root = defaultIntakeRoot();
  const store = new PeriskopeStore(root);
  const secret = alertReplySecret(env);
  const sent = store.automatchAlertSentRows();
  const counts = { total: rows.length, empty: 0, alreadyFiled: 0, toFile: 0, filed: 0, unmatched: 0, failed: 0 };
  for (const raw of rows as ImportRow[]) {
    const mail = mailOfRow(raw);
    if (mail.emailId && !mail.text && !mail.html) {
      const got = await fetchReceivedEmail(mail.emailId, { env });
      if (!got.ok) {
        counts.failed += 1;
        console.log(`skipped (body not readable): ${oneLine(mail.subject ?? "", 60)}`);
        continue;
      }
      mail.text = got.text;
      mail.html = got.html;
    }
    const input = alertReplyInputOf(mail, { store, secret, domain: alertReplyDomain(env), sent });
    if (!input) {
      counts.empty += 1;
      continue;
    }
    if (!input.listingKey) counts.unmatched += 1;
    if (findAlertReplyReview(root, input)) {
      counts.alreadyFiled += 1;
      continue;
    }
    if (apply) {
      fileAlertReplyReview(root, input);
      counts.filed += 1;
    } else {
      counts.toFile += 1;
    }
    const hint = alertReplyHintLabel(input.hint) || "no outcome read";
    console.log(`${oneLine(input.from ?? "unknown sender", 60)} | ${oneLine(input.subject ?? "", 60)} | ${hint} | ${oneLine(input.note ?? "", 80)}`);
  }
  console.log(
    apply
      ? `Filed ${counts.filed} pending review(s). Already filed ${counts.alreadyFiled}. No outcome or words ${counts.empty}. Not matched to a sent alert ${counts.unmatched}. Body unreadable ${counts.failed}. Of ${counts.total} row(s).`
      : `Dry run, nothing written. Would file ${counts.toFile}. Already filed ${counts.alreadyFiled}. No outcome or words ${counts.empty}. Not matched to a sent alert ${counts.unmatched}. Body unreadable ${counts.failed}. Of ${counts.total} row(s). Add --apply to file them.`,
  );
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const root = defaultIntakeRoot();
  if (argv.includes("--list")) {
    listPending(root);
    return 0;
  }
  const file = valueOf(argv, "file");
  if (!file) {
    console.error("Usage: --file PATH [--apply], or --list. See realty/cli/alert-reply-backfill.ts.");
    return 2;
  }
  return importFile(file, argv.includes("--apply"));
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`Import failed: ${(e as Error)?.message ?? "unknown error"}`);
    process.exitCode = 1;
  },
);
