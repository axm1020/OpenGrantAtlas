import { NEED_CATEGORIES, SHARING_SCOPES, ISO_CURRENCY, ISO_COUNTRY, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, CATEGORY_ALIASES, CONCEPT_ALIASES, isRecord, cleanText, canonicalizeConceptText, canonicalCategory, uniqueStrings, clamp, round, tokenize, jaccard, overlapRatio, validEvidence } from "./shared.js";

/**
 * Scores the documentary readiness of an unmet-need record.
 * This is a data-quality measure, not urgency, eligibility, funding likelihood,
 * or a judgement about the social importance of the problem.
 */
export function assessNeedReadiness(need, { now = new Date() } = {}) {
  if (!isRecord(need) || !(now instanceof Date) || !Number.isFinite(now.getTime())
    || typeof need.id !== "string" || !need.id
    || typeof need.organizationId !== "string" || !need.organizationId
    || cleanText(need.title).length < 8 || cleanText(need.title).length > 180
    || cleanText(need.problemStatement).length < 40 || cleanText(need.problemStatement).length > 4000
    || !canonicalCategory(need.category) || !Array.isArray(need.geographies)
    || !Array.isArray(need.requestedCapabilities) || !Array.isArray(need.evidence)) {
    return { ok: false, errors: ["need_and_valid_reference_date_required"] };
  }
  const verified = Array.isArray(need.evidence)
    ? need.evidence.filter(item => item?.reviewStatus === "verified" && validEvidence(item))
    : [];
  const sourceHosts = new Set();
  for (const item of verified) {
    try { sourceHosts.add(new URL(item.sourceUrl).hostname.toLowerCase()); } catch {}
  }
  const distinctSourceHostCount = sourceHosts.size;
  const evidenceCoverage = distinctSourceHostCount >= 3 ? 30
    : distinctSourceHostCount === 2 ? 22 : distinctSourceHostCount === 1 ? 12 : 0;
  const observedDates = verified.map(item => item.observedAt ? Date.parse(item.observedAt) : NaN)
    .filter(timestamp => Number.isFinite(timestamp) && timestamp <= now.getTime());
  const newestObservedAt = observedDates.length ? Math.max(...observedDates) : null;
  const ageDays = newestObservedAt === null ? null : Math.max(0, Math.floor((now.getTime() - newestObservedAt) / 86_400_000));
  const evidenceFreshness = ageDays === null ? 0 : ageDays <= 90 ? 20 : ageDays <= 365 ? 14 : ageDays <= 730 ? 7 : 2;
  const titleLength = cleanText(need.title).length;
  const problemLength = cleanText(need.problemStatement).length;
  const capabilities = Array.isArray(need.requestedCapabilities) ? uniqueStrings(need.requestedCapabilities) : [];
  const problemDefinition = (titleLength >= 8 ? 5 : 0)
    + (problemLength >= 300 ? 10 : problemLength >= 120 ? 7 : problemLength >= 40 ? 3 : 0)
    + (capabilities.length >= 3 ? 5 : capabilities.length === 2 ? 3 : capabilities.length === 1 ? 1 : 0);
  const validCategory = Boolean(canonicalCategory(need.category));
  const validGeographies = Array.isArray(need.geographies) && need.geographies.length > 0
    && need.geographies.length <= MAX_GEOGRAPHIES && need.geographies.every(value => {
      const code = cleanText(value).toUpperCase();
      return code === "GLOBAL" || ISO_COUNTRY.test(code);
    });
  const deliveryScope = (validCategory ? 5 : 0) + (validGeographies ? 5 : 0) + (capabilities.length ? 5 : 0);
  const validBudget = isRecord(need.budget) && ISO_CURRENCY.test(need.budget.currency || "")
    && Number.isFinite(need.budget.minimum) && need.budget.minimum >= 0
    && Number.isFinite(need.budget.maximum) && need.budget.maximum >= need.budget.minimum
    && cleanText(need.budget.basis).length >= 8;
  const validBeneficiaryEstimate = Number.isSafeInteger(need.beneficiaryEstimate) && need.beneficiaryEstimate > 0;
  const planningTransparency = (validBudget ? 8 : 0) + (validBeneficiaryEstimate ? 7 : 0);
  const components = { verifiedEvidenceBreadth: evidenceCoverage, evidenceFreshness, problemDefinition, deliveryScope, planningTransparency };
  const score = Object.values(components).reduce((sum, value) => sum + value, 0);
  const gaps = [];
  if (distinctSourceHostCount === 0) gaps.push("independently_verified_evidence_missing");
  else if (distinctSourceHostCount < 2) gaps.push("source_host_diversity_limited");
  if (ageDays === null) gaps.push("evidence_observation_date_missing");
  else if (ageDays > 365) gaps.push("evidence_needs_refresh");
  if (problemLength < 120) gaps.push("problem_statement_needs_specificity");
  if (capabilities.length < 2) gaps.push("delivery_capabilities_need_definition");
  if (!validBudget) gaps.push("budget_basis_not_documented");
  if (!validBeneficiaryEstimate) gaps.push("beneficiary_estimate_not_documented");
  return {
    ok: true, needId: typeof need.id === "string" ? need.id : null, readinessScore: score, components,
    evidence: { verifiedReferenceCount: verified.length, distinctSourceHostCount,
      newestObservedAt: newestObservedAt === null ? null : new Date(newestObservedAt).toISOString(), ageDays },
    selfReportedUrgency: Number.isInteger(need.urgency) ? clamp(need.urgency, 1, 5) : null,
    gaps,
    interpretation: score >= 80 ? "well_documented_demand" : score >= 55 ? "documentary_gaps_remain" : "insufficient_documentary_readiness",
    notEvidenceOf: ["funding_availability", "funder_intent", "eligibility", "implementation_feasibility", "social_impact"],
    algorithmVersion: "need-readiness-v1"
  };
}

/** Stable, explainable prioritisation for curator review; never ranks funding probability. */
export function rankUnfundedNeeds(needs, { now = new Date(), limit = 100 } = {}) {
  if (!Array.isArray(needs) || needs.length > 10_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    return { ok: false, errors: ["invalid_need_collection_or_limit"] };
  }
  const ranked = [];
  const excluded = [];
  for (const need of needs) {
    const assessed = assessNeedReadiness(need, { now });
    if (!assessed.ok || typeof need?.id !== "string" || !need.id) {
      excluded.push({ needId: typeof need?.id === "string" ? need.id : null, reason: "invalid_need_record" });
      continue;
    }
    ranked.push({ needId: need.id, organizationId: typeof need.organizationId === "string" ? need.organizationId : null,
      readinessScore: assessed.readinessScore, selfReportedUrgency: assessed.selfReportedUrgency,
      evidence: assessed.evidence, gaps: assessed.gaps, interpretation: assessed.interpretation,
      algorithmVersion: assessed.algorithmVersion });
  }
  ranked.sort((a, b) => b.readinessScore - a.readinessScore
    || (b.selfReportedUrgency ?? 0) - (a.selfReportedUrgency ?? 0) || a.needId.localeCompare(b.needId));
  return { ok: true, ranked: ranked.slice(0, limit), total: ranked.length, excluded };
}
