import test from "node:test";
import assert from "node:assert/strict";
import { analyzeGrantEconomics, grantEconomicsLimits } from "../src/grant-economics.js";

const baseline = {
  currency: "eur",
  awardAmount: 400000,
  matchAmount: 100000,
  availableCash: 80000,
  monthlyCashBurn: 25000,
  reimbursementDelayDays: 30,
  costs: {
    delivery: 300000,
    administration: 50000,
    compliance: 15000,
    audit: 10000,
    application: 5000,
    other: 20000
  }
};

test("normalizes currency and calculates transparent project funding totals", () => {
  const result = analyzeGrantEconomics(baseline);
  assert.equal(result.ok, true);
  assert.equal(result.currency, "EUR");
  assert.equal(result.totals.totalProjectCost, 400000);
  assert.equal(result.totals.totalCommittedFunding, 500000);
  assert.equal(result.totals.residualFundingGap, 0);
  assert.equal(result.totals.unallocatedFunding, 100000);
  assert.equal(result.totals.matchSharePercent, 25);
});

test("does not double-count required match as an additional project cost", () => {
  const result = analyzeGrantEconomics({ ...baseline, awardAmount: 300000, matchAmount: 100000 });
  assert.equal(result.totals.totalProjectCost, 400000);
  assert.equal(result.totals.totalCommittedFunding, 400000);
  assert.equal(result.totals.residualFundingGap, 0);
});

test("calculates reimbursement-delay working capital and cash shortfall scenarios", () => {
  const result = analyzeGrantEconomics(baseline);
  assert.equal(result.liquidity.baseWorkingCapitalNeed, 125000);
  assert.equal(result.liquidity.baseCashShortfall, 45000);
  assert.deepEqual(result.liquidity.scenarios.map(x => x.additionalDelayDays), [0, 30, 60, 90]);
  assert.equal(result.liquidity.scenarios[3].estimatedWorkingCapitalNeed, 200000);
  assert.equal(result.riskLevel, "high");
});

test("distinguishes a residual funding gap from unallocated award headroom", () => {
  const gap = analyzeGrantEconomics({ ...baseline, awardAmount: 250000, matchAmount: 50000 });
  assert.equal(gap.totals.residualFundingGap, 100000);
  assert.equal(gap.totals.unallocatedFunding, 0);
  const headroom = analyzeGrantEconomics({ ...baseline, awardAmount: 500000, matchAmount: 0 });
  assert.equal(headroom.totals.residualFundingGap, 0);
  assert.equal(headroom.totals.unallocatedFunding, 100000);
});

test("fails closed for malformed values, invalid currency, and non-finite numbers", () => {
  assert.equal(analyzeGrantEconomics(null).ok, false);
  assert.ok(analyzeGrantEconomics({ ...baseline, currency: "EURO" }).errors.includes("valid_iso_currency_required"));
  assert.ok(analyzeGrantEconomics({ ...baseline, awardAmount: -1 }).errors.includes("awardAmount_must_be_non_negative_number"));
  assert.ok(analyzeGrantEconomics({ ...baseline, monthlyCashBurn: Infinity }).errors.includes("monthlyCashBurn_must_be_non_negative_number"));
  assert.ok(analyzeGrantEconomics({ ...baseline, costs: [] }).errors.includes("costs_must_be_object"));
});

test("defaults omitted cost categories to zero and exposes assumptions", () => {
  const result = analyzeGrantEconomics({ ...baseline, costs: { delivery: 100 } });
  assert.equal(result.ok, true);
  assert.equal(result.totals.totalProjectCost, 100);
  assert.equal(result.costBreakdown.audit, 0);
  assert.ok(result.assumptions.some(x => /not profit/i.test(x)));
  assert.match(result.disclaimer, /does not predict award or payment/i);
});

test("documents bounded scenario categories", () => {
  assert.deepEqual(grantEconomicsLimits.additionalDelayScenariosDays, [0, 30, 60, 90]);
});
