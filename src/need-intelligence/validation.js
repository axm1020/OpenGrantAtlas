import { NEED_CATEGORIES, SHARING_SCOPES, ISO_CURRENCY, ISO_COUNTRY, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, CATEGORY_ALIASES, CONCEPT_ALIASES, isRecord, cleanText, canonicalizeConceptText, canonicalCategory, uniqueStrings, clamp, round, tokenize, jaccard, overlapRatio, validEvidence } from "./shared.js";

/**
 * Validates a demand-side problem submission. Unknown values stay unknown:
 * missing budgets and beneficiary counts are never coerced to zero.
 */
export function validateNeedSubmission(input = {}) {
  if (!isRecord(input)) return { ok: false, errors: ["input_must_be_object"] };
  const errors = [];
  const title = cleanText(input.title);
  const problemStatement = typeof input.problemStatement === "string" ? input.problemStatement.trim() : "";
  const category = canonicalCategory(input.category);
  const geographies = Array.isArray(input.geographies) ? [...new Set(input.geographies.map(x => cleanText(x).toUpperCase()))] : [];
  const requestedCapabilities = Array.isArray(input.requestedCapabilities)
    ? uniqueStrings(input.requestedCapabilities) : [];
  if (input.requestedCapabilities !== undefined && !Array.isArray(input.requestedCapabilities)) {
    errors.push("requested_capabilities_must_be_array");
  }
  const sharingScope = "private";
  const urgency = input.urgency ?? 3;
  const beneficiaryEstimate = input.beneficiaryEstimate ?? null;
  const budget = input.budget ?? null;
  const evidence = input.evidence ?? [];

  if (title.length < 8 || title.length > 180) errors.push("title_length_invalid");
  if (problemStatement.length < 40 || problemStatement.length > 4000) errors.push("problem_statement_length_invalid");
  if (!NEED_CATEGORIES.includes(category)) errors.push("unsupported_need_category");
  if (!geographies.length || geographies.length > MAX_GEOGRAPHIES || geographies.some(x => x !== "GLOBAL" && !ISO_COUNTRY.test(x))) {
    errors.push("geographies_must_be_iso_country_codes_or_global");
  }
  if (requestedCapabilities.length > MAX_TAGS || requestedCapabilities.some(x => x.length > 64)) errors.push("requested_capabilities_invalid");
  if (input.sharingScope !== undefined && input.sharingScope !== "private") {
    errors.push("sharing_consent_must_be_granted_separately");
  }
  if (!Number.isInteger(urgency) || urgency < 1 || urgency > 5) errors.push("urgency_must_be_integer_1_to_5");
  if (beneficiaryEstimate !== null && (!Number.isSafeInteger(beneficiaryEstimate) || beneficiaryEstimate < 1)) {
    errors.push("beneficiary_estimate_must_be_positive_integer_or_null");
  }
  if (!Array.isArray(evidence) || evidence.length > 50 || evidence.some(item => !validEvidence(item))) {
    errors.push("evidence_records_invalid");
  }
  if (budget !== null) {
    if (!isRecord(budget) || !ISO_CURRENCY.test(budget.currency || "")
      || !Number.isFinite(budget.minimum) || budget.minimum < 0
      || !Number.isFinite(budget.maximum) || budget.maximum < budget.minimum
      || typeof budget.basis !== "string" || cleanText(budget.basis).length < 8) {
      errors.push("budget_estimate_invalid");
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title,
      problemStatement,
      category,
      geographies,
      requestedCapabilities,
      urgency,
      beneficiaryEstimate,
      budget: budget ? {
        currency: budget.currency,
        minimum: budget.minimum,
        maximum: budget.maximum,
        basis: cleanText(budget.basis)
      } : null,
      sharingScope,
      evidence: evidence.map(item => ({
        sourceUrl: new URL(item.sourceUrl).toString(),
        contentHash: item.contentHash.toLowerCase(),
        sourceType: item.sourceType,
        reviewStatus: "pending",
        observedAt: item.observedAt ?? null
      })),
      evidenceReadiness: "unverified",
      status: input.status === "draft" ? "draft" : "submitted"
    }
  };
}

