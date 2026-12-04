/**
 * Money and currency typed by people: "TT$1,500,000", "1.5m", "15k", "$2 million", "TTD 15000". The same rules as the CRM's
 * supabase/functions/_shared/moneyAmount.ts (realtyf1on1inalsite PR #73, head 3aa1fb0; re-sync when it lands). A suffix is read; a
 * magnitude is never guessed from the size of the number ("4" stays 4), and text that is not one amount is null. Pure. Portable: no node:*,
 * no next, no bare process.
 */

const MULTIPLIER: Record<string, number> = {
  k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, mn: 1e6, mil: 1e6, mill: 1e6, million: 1e6, millions: 1e6,
};

const CURRENCY_WORDS = /ttd|usd|\btt\b|\bus\b|dollars?|[$]/gi;
const GROUPED = /^\d{1,3}(,\d{3})+(\.\d+)?$/;
const PLAIN = /^\d+(\.\d+)?$/;

function readAmount(text: string): number | null {
  const cleaned = text.toLowerCase().replace(CURRENCY_WORDS, " ").replace(/\s+/g, " ").trim();
  const match = cleaned.match(/^([\d,]+(?:\.\d+)?)\s?([a-z]+)?$/);
  if (!match) return null;
  const digits = match[1];
  if (!PLAIN.test(digits) && !GROUPED.test(digits)) return null;
  const suffix = match[2];
  if (suffix && !(suffix in MULTIPLIER)) return null;
  const value = Number(digits.replace(/,/g, "")) * (suffix ? MULTIPLIER[suffix] : 1);
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/** One amount in dollars, or null when the text is not a single amount (a range, words, a negative). */
export function parseMoneyAmount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== "string") return null;
  return readAmount(raw);
}

export type BudgetCurrency = "TTD" | "USD";

/** "usd", "US$", "US dollars" as USD; "ttd", "TT$" as TTD. Null when the text names neither. */
export function normalizeCurrency(raw: unknown): BudgetCurrency | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/[\s.]+/g, "");
  if (["usd", "us", "us$", "$us", "usdollar", "usdollars"].includes(key)) return "USD";
  if (["ttd", "tt", "tt$", "$tt", "ttdollar", "ttdollars"].includes(key)) return "TTD";
  return null;
}

/** Empty or unknown text keeps the long-standing default: TTD. */
export function currencyOrDefault(raw: unknown): BudgetCurrency {
  return normalizeCurrency(raw) ?? "TTD";
}
