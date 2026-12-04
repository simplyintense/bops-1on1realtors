import assert from "node:assert/strict";
import { test } from "node:test";
import { findBudget } from "../extract.ts";
import { bareBudgetOf } from "../flow/place-guess.ts";

/**
 * Sale shorthand: a bare small figure in a budget reads in millions, and only in a sale message (or with a $ and a budget word).
 * Rent, monthly, sizes and rates are not read so. Invented asks only.
 */

test("Max $1.9 is TT$1.9m, the same as $1.9M and 1.9 mil", () => {
  assert.deepEqual(findBudget("Max $1.9"), { min: null, max: 1_900_000, currency: "TTD", period: null, text: "Max $1.9" });
  assert.equal(findBudget("$1.9M")?.max, 1_900_000);
  assert.equal(findBudget("1.9 mil")?.max, 1_900_000);
  assert.equal(findBudget("Max $1.9 USD")?.currency, "USD");
  assert.equal(findBudget("Max US$1.9")?.max, 1_900_000);
  assert.equal(findBudget("Max US$1.9")?.currency, "USD");
});

test("a bare decimal budget in a sale ask is millions: with a $, or with a buy word", () => {
  assert.equal(findBudget("Buying a 3 bed townhouse in Maraval, budget 1.9")?.max, 1_900_000);
  assert.equal(findBudget("Looking to buy a 2 bed, budget $1.9")?.max, 1_900_000);
  assert.equal(findBudget("Looking to buy, $1.9 is the most")?.max, 1_900_000);
  assert.equal(findBudget("For sale: budget 2.5")?.max, 2_500_000);
  assert.equal(findBudget("Buying, budget $2")?.max, 2_000_000, "a whole $ figure of 1 to 9 is millions");
});

test("a sale budget range in decimals is millions on both ends", () => {
  assert.deepEqual(findBudget("Buying, budget 1.9-2.5"), { min: 1_900_000, max: 2_500_000, currency: "TTD", period: null, text: "1.9-2.5" });
});

test("a bare decimal with no $ and no buy word is not read: the teach path asks what it means", () => {
  assert.equal(findBudget("budget 2.7"), null);
  assert.equal(findBudget("Budget 1.9"), null);
  assert.equal(bareBudgetOf("Budget 2.7")?.figure, 2.7);
});

test("a rent message with Max $1.9 is not millions", () => {
  assert.equal(findBudget("Looking to rent a 2 bed in Maraval, max $1.9"), null);
  assert.equal(findBudget("Looking to rent a 2 bed in Maraval. Max $1.9"), null, "a rent word anywhere in the message counts");
  assert.equal(findBudget("Rent budget 1.9-2.5"), null);
  assert.equal(findBudget("Max $1.9 a month"), null);
});

test("rent money stays as it was: $1,900 is 1900 a month, and $8,000 is 8000", () => {
  const rent = findBudget("Rent $1,900 a month");
  assert.equal(rent?.max, 1900);
  assert.equal(rent?.period, "month");
  assert.equal(findBudget("My budget is $1,900 a month")?.max, 1900);
  assert.equal(findBudget("My budget is $1,900 a month")?.period, "month");
  assert.equal(findBudget("Looking to rent, max $8,000 a month")?.max, 8000);
  assert.equal(findBudget("Looking to rent, max $8,000")?.max, 8000);
});

test("a sale $2.5m is already millions and is not read twice", () => {
  assert.equal(findBudget("Buying, $2.5m")?.max, 2_500_000);
  assert.equal(findBudget("Buying, budget 2.5m")?.max, 2_500_000);
});

test("real small figures stay as they are: $500 and $1,900 are not millions, and sizes and rates are not budgets", () => {
  assert.equal(findBudget("Buying, budget $500"), null);
  assert.equal(findBudget("Buying, $15,000")?.max, 15_000);
  assert.equal(findBudget("Buying, $1,900")?.max, 1_900);
  assert.equal(findBudget("Buying a 2 bed, budget 2 bed"), null);
  assert.equal(findBudget("Buying 3 bed, budget 1.9/sq ft"), null, "a rate per square foot");
  assert.equal(findBudget("Buying, budget $2 per sq ft"), null);
  assert.equal(findBudget("Buying, budget 2 bedrooms"), null);
});
