import { NEED_CATEGORIES, SHARING_SCOPES, ISO_CURRENCY, ISO_COUNTRY, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, CATEGORY_ALIASES, CONCEPT_ALIASES, isRecord, cleanText, canonicalizeConceptText, canonicalCategory, uniqueStrings, clamp, round, tokenize, jaccard, overlapRatio, validEvidence } from "./shared.js";

/**
 * Produces a draft program concept only from a candidate cluster. No external
 * party is contacted and no partner, funder, or participant is committed.
 */
export function createFundingProgramConcept(cluster, { objective, proposedDurationMonths = null } = {}) {
  if (!isRecord(cluster) || cluster.status !== "candidate_cluster" || cluster.needCount < 2
    || !Array.isArray(cluster.participatingOrganizations) || cluster.participatingOrganizations.length < 2
    || !Array.isArray(cluster.memberNeedIds) || cluster.memberNeedIds.length < 2
    || !Array.isArray(cluster.geographies) || !Array.isArray(cluster.requestedCapabilities)
    || !canonicalCategory(cluster.category) || !isRecord(cluster.budgetEnvelope)) {
    return { ok: false, errors: ["multi_organization_candidate_cluster_required"] };
  }
  const cleanObjective = cleanText(objective);
  if (cleanObjective.length < 20 || cleanObjective.length > 2000) return { ok: false, errors: ["program_objective_invalid"] };
  if (proposedDurationMonths !== null && (!Number.isInteger(proposedDurationMonths) || proposedDurationMonths < 1 || proposedDurationMonths > 120)) {
    return { ok: false, errors: ["duration_must_be_1_to_120_months_or_null"] };
  }
  return {
    ok: true,
    concept: {
      title: `Collaborative ${cluster.category} response across ${cluster.geographies.slice(0, 3).join(", ")}`,
      objective: cleanObjective,
      category: canonicalCategory(cluster.category),
      participatingOrganizationCount: cluster.participatingOrganizations.length,
      participatingOrganizationIds: [...cluster.participatingOrganizations],
      sourceNeedIds: [...cluster.memberNeedIds],
      geographies: [...cluster.geographies],
      requiredCapabilities: [...cluster.requestedCapabilities],
      indicativeBudget: cluster.budgetEnvelope,
      proposedDurationMonths,
      lifecycleState: "draft",
      approvalRequiredFromAllParticipants: true,
      fundingStatus: "not_funded",
      disclaimers: [
        "This is a concept for discussion, not a grant offer or confirmed funding programme.",
        "Budget figures are aggregated estimates and require validation by participating organizations.",
        "No participant, funder, or delivery partner is committed until separately consented and documented."
      ]
    }
  };
}

