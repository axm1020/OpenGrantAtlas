const COST_KEYS = Object.freeze(["delivery", "administration", "compliance", "audit", "application", "other"]);
const DELAY_SCENARIOS = Object.freeze([0, 30, 60, 90]);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const finiteNonNegative = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const roundMoney = value => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Produces a transparent planning estimate for a grant opportunity.
 *
 * Costs are applicant-side project costs, not accounting entries. The required
 * match is a funding source within the project budget and is never added twice.
 * A reimbursement delay is a stress-test assumption, not a promise about when
 * a funder will pay. This engine does not determine grant eligibility.
 */
export function analyzeGrantEconomics(input = {}) {
  if (!isRecord(input)) return { ok: false, errors: ["input_must_be_object"] };
  const errors = [];
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(currency)) errors.push("valid_iso_currency_required");

  for (const key of ["awardAmount", "matchAmount", "availableCash", "monthlyCashBurn", "reimbursementDelayDays"]) {
    if (!finiteNonNegative(input[key])) errors.push(`${key}_must_be_non_negative_number`);
  }
  if (!isRecord(input.costs)) errors.push("costs_must_be_object");
  const costs = {};
  for (const key of COST_KEYS) {
    const value = input.costs?.[key] ?? 0;
    if (!finiteNonNegative(value)) errors.push(`costs.${key}_must_be_non_negative_number`);
    else costs[key] = value;
  }
  if (errors.length) return { ok: false, errors };

  const totalProjectCost = roundMoney(COST_KEYS.reduce((sum, key) => sum + costs[key], 0));
  const totalCommittedFunding = roundMoney(input.awardAmount + input.matchAmount);
  const residualFundingGap = roundMoney(Math.max(0, totalProjectCost - totalCommittedFunding));
  const unallocatedFunding = roundMoney(Math.max(0, totalCommittedFunding - totalProjectCost));
  const matchSharePercent = totalProjectCost > 0
    ? roundMoney((input.matchAmount / totalProjectCost) * 100)
    : 0;
  const monthlyBurn = input.monthlyCashBurn;
  const scenarios = DELAY_SCENARIOS.map(delayDays => {
    const assumedDelay = input.reimbursementDelayDays + delayDays;
    const monthsOfDelay = assumedDelay / 30;
    const workingCapitalNeed = roundMoney(monthlyBurn * monthsOfDelay + input.matchAmount);
    return {
      additionalDelayDays: delayDays,
      totalAssumedDelayDays: assumedDelay,
      estimatedWorkingCapitalNeed: workingCapitalNeed,
      estimatedCashShortfall: roundMoney(Math.max(0, workingCapitalNeed - input.availableCash))
    };
  });

  const baseScenario = scenarios[0];
  const riskLevel = residualFundingGap > 0 || baseScenario.estimatedCashShortfall > 0
    ? "high"
    : baseScenario.estimatedWorkingCapitalNeed > input.availableCash * 0.5
      ? "moderate"
      : "lower";

  return {
    ok: true,
    currency,
    totals: {
      awardAmount: roundMoney(input.awardAmount),
      requiredMatch: roundMoney(input.matchAmount),
      totalProjectCost,
      totalCommittedFunding,
      residualFundingGap,
      unallocatedFunding,
      matchSharePercent
    },
    liquidity: {
      availableCash: roundMoney(input.availableCash),
      monthlyCashBurn: roundMoney(monthlyBurn),
      statedReimbursementDelayDays: input.reimbursementDelayDays,
      baseWorkingCapitalNeed: baseScenario.estimatedWorkingCapitalNeed,
      baseCashShortfall: baseScenario.estimatedCashShortfall,
      scenarios
    },
    costBreakdown: Object.fromEntries(COST_KEYS.map(key => [key, roundMoney(costs[key])])),
    riskLevel,
    assumptions: [
      "All cost inputs are estimates supplied by the applicant and are not independently verified.",
      "Required match is treated as part of project financing and is not added to project costs a second time.",
      "Working-capital scenarios use a straight-line monthly cash-burn assumption and do not model actual funder payment schedules.",
      "Unallocated funding is not profit or unrestricted income; award terms determine allowable use and return of unused funds."
    ],
    disclaimer: "Planning support only. This is not accounting, tax, legal, eligibility, or funding advice, and it does not predict award or payment."
  };
}

export const grantEconomicsLimits = Object.freeze({
  supportedCostCategories: COST_KEYS,
  additionalDelayScenariosDays: DELAY_SCENARIOS
});
