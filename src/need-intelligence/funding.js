import { isRecord, SHA256, overlapRatio, canonicalCategory, round, clamp, cleanText, NEED_CATEGORIES, SHARING_SCOPES, MAX_TAGS, MAX_GEOGRAPHIES } from "./shared.js";

function signalEvidenceIsVerified(signal) {
  if (!isRecord(signal) || signal.verificationStatus !== "verified"
    || !SHA256.test(signal.contentHash || "")
    || !["official", "research", "first_party", "other"].includes(signal.sourceType)) return false;
  try {
    return new URL(signal.sourceUrl).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Ranks public funder signals by evidence-backed alignment. The score is not
 * a probability, award prediction, or evidence that a programme is planned.
 */
export function rankFundingSignals(need, signals) {
  if (!isRecord(need) || !Array.isArray(signals)) return { ok: false, errors: ["need_and_signals_required"] };
  const ranked = signals.filter(signalEvidenceIsVerified).map(signal => {
    const themeFit = overlapRatio(need.requestedCapabilities || [], signal.priorityTags || []);
    const needCategory = canonicalCategory(need.category);
    const categoryFit = needCategory && (signal.sectors || []).some(sector => canonicalCategory(sector) === needCategory) ? 1 : 0;
    const geographyFit = overlapRatio(need.geographies || [], signal.geographies || []);
    const globalFit = (signal.geographies || []).includes("GLOBAL") ? 1 : 0;
    const evidenceAgeDays = Number.isFinite(signal.evidenceAgeDays) ? Math.max(0, signal.evidenceAgeDays) : null;
    const freshness = evidenceAgeDays === null ? 0 : clamp(1 - evidenceAgeDays / 730, 0, 1);
    const components = {
      priorityAlignment: round(themeFit * 35),
      sectorAlignment: round(categoryFit * 20),
      geographyAlignment: round(Math.max(geographyFit, globalFit) * 20),
      sourceQuality: signal.sourceType === "official" ? 15 : signal.sourceType === "research" ? 10 : 5,
      freshness: round(freshness * 10)
    };
    const alignmentScore = Object.values(components).reduce((sum, value) => sum + value, 0);
    return {
      signalId: signal.id,
      funderId: signal.funderId,
      funderName: signal.funderName,
      alignmentScore,
      components,
      source: { url: signal.sourceUrl, contentHash: signal.contentHash, observedAt: signal.observedAt ?? null },
      interpretation: alignmentScore >= 65 ? "strong_evidence_alignment"
        : alignmentScore >= 40 ? "partial_evidence_alignment" : "weak_evidence_alignment",
      notEvidenceOf: ["unannounced_grant", "available_budget", "funder_intent_to_award", "eligibility", "award_probability"]
    };
  });
  return { ok: true, ranked: ranked.sort((a, b) => b.alignmentScore - a.alignmentScore || String(a.signalId).localeCompare(String(b.signalId))) };
}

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

export const needIntelligenceLimits = Object.freeze({
  categories: NEED_CATEGORIES,
  sharingScopes: [...SHARING_SCOPES],
  maxTags: MAX_TAGS,
  maxGeographies: MAX_GEOGRAPHIES,
  algorithmVersion: "need-cluster-v2-multilingual-aliases",
  supportedAliasLanguages: ["ar", "en", "tr"]
});

