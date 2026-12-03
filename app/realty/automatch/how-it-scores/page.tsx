import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { howItScoresGuide } from "@/realty/flow/how-it-scores.ts";
import { viewer } from "../../viewer";
import { ScoreBadge, SCORE_BAND_STYLE } from "../score-badge";

/**
 * Admin-only guide to Auto-Match scoring. Every figure is rendered from howItScoresGuide(),
 * which reads the live scoring constants and calls the real scorer for the worked examples.
 */

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "How it scores · Automatch · 1on1 Realtors staff", robots: { index: false, follow: false } };

const BANNED = /bops|periskope|\bfly\b|supabase|internal host|data path/i;

export default async function HowItScoresPage() {
  const { deskAdmin } = await viewer();
  if (!deskAdmin) redirect("/realty/desk");

  const guide = howItScoresGuide();
  const textDump = JSON.stringify(guide);
  if (BANNED.test(textDump)) {
    throw new Error("How it scores guide contains a forbidden internal name");
  }

  return (
    <main className="mx-auto w-full max-w-3xl px-5 py-10">
      <p className="rt-eyebrow">
        <Link href="/realty/automatch" className="rt-link">
          Automatch
        </Link>
        {" · "}Admin
      </p>
      <h1 className="mt-2 text-3xl font-semibold">How it scores</h1>
      <p className="rt-muted mt-3">
        Auto-Match scores each request against a listing out of 100. The figures on this page come from the live scoring rules, so they stay in step when the weights change.
      </p>

      <section className="mt-8" aria-labelledby="bands-heading">
        <h2 id="bands-heading" className="text-2xl font-semibold">
          What the score means
        </h2>
        <ul className="mt-4 grid gap-3">
          <li className="rt-card flex items-center gap-3 p-4">
            <ScoreBadge score={guide.strong} />
            <div>
              <p className="font-medium">
                {guide.strong} and above · {SCORE_BAND_STYLE.strong.label}
              </p>
              <p className="rt-muted text-sm">Shown first, and used for lead cards.</p>
            </div>
          </li>
          <li className="rt-card flex items-center gap-3 p-4">
            <ScoreBadge score={guide.fair} />
            <div>
              <p className="font-medium">
                {guide.fair} to {guide.strong - 1} · {SCORE_BAND_STYLE.fair.label}
              </p>
              <p className="rt-muted text-sm">Shown when you switch to “{guide.fair} and above”.</p>
            </div>
          </li>
          <li className="rt-card p-4">
            <p className="font-medium">Below {guide.fair}</p>
            <p className="rt-muted text-sm">Hidden. The pair is not listed.</p>
          </li>
        </ul>
      </section>

      <section className="mt-8" aria-labelledby="factors-heading" data-tour="how-it-scores-factors">
        <h2 id="factors-heading" className="text-2xl font-semibold">
          How the 100 points are made up
        </h2>
        <p className="rt-muted mt-2 text-sm">The parts add up to {guide.maxPoints}. The score is their rounded sum, then any furnishing deduction is taken off, and the result is kept between 0 and 100. Lot size is the one extra part: when a request and a listing both give a lot size it adds up to {guide.lot.points} points, and the total is scaled back to 100 (it is out of {guide.lot.outOf}), so a strong or fair match means the same either way.</p>
        <ol className="mt-4 grid gap-3">
          {guide.factors.map((f) => (
            <li key={f.id} className="rt-card p-4">
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="font-medium">{f.label}{f.optional ? " (only when both sides give it)" : ""}</h3>
                <p className="text-sm font-semibold tabular-nums">{f.optional ? `up to ${f.points}` : f.points}</p>
              </div>
              <p className="rt-muted mt-2 text-sm">{f.detail}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="mt-8" aria-labelledby="penalties-heading">
        <h2 id="penalties-heading" className="text-2xl font-semibold">
          Furnishing, and what is not penalised
        </h2>
        <div className="rt-card mt-4 grid gap-3 p-4">
          <p>
            On a rental, a furnished-type request (FF or FFE) against an unfurnished listing, or the other way round, loses{" "}
            <strong>{guide.furnishing.hardMismatch} points</strong>
            {guide.furnishing.hardMismatch === guide.nearbyPoints ? " — the same weight as nearby versus the same area" : ""}.
          </p>
          <p>{guide.noPenalty[0]}</p>
          <ul className="grid gap-1 text-sm">
            {(Object.keys(guide.furnishing.labels) as Array<keyof typeof guide.furnishing.labels>).map((k) => (
              <li key={k}>
                <span className="font-medium">{guide.furnishing.labels[k]}</span>
              </li>
            ))}
          </ul>
          {guide.noPenalty.slice(1).map((line) => (
            <p key={line} className="rt-muted text-sm">
              {line}
            </p>
          ))}
        </div>
      </section>

      <section className="mt-8" aria-labelledby="teach-heading">
        <h2 id="teach-heading" className="text-2xl font-semibold">
          How Teach and feedback change results
        </h2>
        <ul className="mt-4 grid gap-3">
          {guide.teachAndFeedback.map((line) => (
            <li key={line} className="rt-card p-4 text-sm">
              {line}
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-8" aria-labelledby="examples-heading">
        <h2 id="examples-heading" className="text-2xl font-semibold">
          Worked examples
        </h2>
        <p className="rt-muted mt-2 text-sm">These scores are worked out by the real scorer when this page is built, not written in by hand.</p>
        <ol className="mt-4 grid gap-4">
          {guide.examples.map((ex) => (
            <li key={ex.id} className="rt-card grid gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="font-medium">{ex.title}</h3>
                <div className="flex items-center gap-2">
                  <ScoreBadge score={ex.result.score} size="lg" />
                  <span className="rt-muted text-xs">{ex.band ? `${ex.band} · ${ex.band === "strong" ? `${guide.strong}+` : `${guide.fair}–${guide.strong - 1}`}` : `below ${guide.fair}`}</span>
                </div>
              </div>
              <p className="text-sm">
                <span className="rt-muted">Request: </span>
                {ex.ask}
              </p>
              <p className="text-sm">
                <span className="rt-muted">Listing: </span>
                {ex.listing}
              </p>
              <p className="rt-muted text-sm">{ex.result.reason}</p>
              <p className="text-sm tabular-nums">
                Area {Math.round(ex.result.parts.area)}, budget {Math.round(ex.result.parts.price)}, bedrooms {Math.round(ex.result.parts.beds)}, sale or rent {Math.round(ex.result.parts.saleRent)}, type {Math.round(ex.result.parts.kind)}, recency {Math.round(ex.result.parts.recency)}
                {ex.result.score !== Math.round(ex.result.parts.area + ex.result.parts.price + ex.result.parts.beds + ex.result.parts.saleRent + ex.result.parts.kind + ex.result.parts.recency)
                  ? `. After the furnishing deduction, the score is ${ex.result.score}.`
                  : "."}
              </p>
            </li>
          ))}
        </ol>
      </section>

      <section className="mt-8" aria-labelledby="glossary-heading">
        <h2 id="glossary-heading" className="text-2xl font-semibold">
          Shorthand the system reads
        </h2>
        <dl className="mt-4 grid gap-3">
          {guide.glossary.map((g) => (
            <div key={g.term} className="rt-card p-4">
              <dt className="font-medium">{g.term}</dt>
              <dd className="rt-muted mt-1 text-sm">{g.meaning}</dd>
            </div>
          ))}
        </dl>
      </section>
    </main>
  );
}
