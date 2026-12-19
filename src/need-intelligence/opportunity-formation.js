import { createHash } from "node:crypto";
import { canonicalCategory, uniqueStrings, isRecord, round } from "./shared.js";
import { rankFundingSignals } from "./funding-signals.js";
import { rankDeliveryPartners } from "./delivery-partners.js";

/**
 * Composes verified funder signals and evidenced delivery capabilities into
 * reviewable opportunity-formation candidates. No funding commitment,
 * eligibility decision, or partner consent is inferred by this function.
 */
export function buildOpportunityFormationCandidates(cluster, fundingSignals, partners, {
  maxCandidates = 20,
  minimumFunderAlignment = 35,
  minimumPartnerFit = 35
} = {}) {
  if (!isRecord(cluster) || cluster.status !== "candidate_cluster"
    || !canonicalCategory(cluster.category)
    || !Array.isArray(cluster.memberNeedIds) || cluster.memberNeedIds.length < 2
    || !Array.isArray(cluster.participatingOrganizations) || cluster.participatingOrganizations.length < 2
    || !Array.isArray(cluster.geographies) || !Array.isArray(cluster.requestedCapabilities)
    || !Array.isArray(fundingSignals) || fundingSignals.length > 1000
    || !Array.isArray(partners) || partners.length > 500
    || !Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 100
    || !Number.isFinite(minimumFunderAlignment) || minimumFunderAlignment < 0 || minimumFunderAlignment > 100
    || !Number.isFinite(minimumPartnerFit) || minimumPartnerFit < 0 || minimumPartnerFit > 100) {
    return { ok: false, errors: ["invalid_opportunity_formation_inputs"] };
  }

  const signalIds = fundingSignals.map(signal => isRecord(signal) ? signal.id : null);
  if (signalIds.some(id => typeof id !== "string" || !id.trim() || id.length > 128)
    || new Set(signalIds).size !== signalIds.length) {
    return { ok: false, errors: ["funding_signal_ids_must_be_unique_and_valid"] };
  }

  const needProjection = {
    category: cluster.category,
    geographies: cluster.geographies,
    requestedCapabilities: cluster.requestedCapabilities
  };
  const funderResult = rankFundingSignals(needProjection, fundingSignals);
  const partnerResult = rankDeliveryPartners(cluster, partners);
  if (!funderResult.ok || !partnerResult.ok) {
    return { ok: false, errors: ["opportunity_formation_scoring_failed"] };
  }

  const funders = funderResult.ranked.filter(item => item.alignmentScore >= minimumFunderAlignment);
  const deliveryPartners = partnerResult.ranked.filter(item => item.fitScore >= minimumPartnerFit);
  const warnings = [];
  if (funders.length === 0) warnings.push("no_verified_funder_signal_meets_threshold");
  if (deliveryPartners.length === 0) warnings.push("no_evidenced_delivery_partner_meets_threshold");
  if (cluster.budgetEnvelope?.currency == null) warnings.push("budget_currency_or_estimate_is_incomplete");
  if (cluster.needCount !== cluster.memberNeedIds.length) warnings.push("cluster_member_count_requires_review");

  const candidates = funders.map(funder => {
    const topPartners = deliveryPartners.slice(0, 10);
    const partnerFit = topPartners.length
      ? round(topPartners.slice(0, 3).reduce((sum, partner) => sum + partner.fitScore, 0) / Math.min(3, topPartners.length))
      : null;
    const readiness = partnerFit === null ? null : round((funder.alignmentScore * 0.5) + (partnerFit * 0.5));
    return {
      candidateId: createHash("sha256").update(JSON.stringify([
        "opportunity-formation-v1",
        cluster.memberNeedIds.slice().sort(),
        String(funder.signalId)
      ])).digest("hex"),
      cluster: {
        category: canonicalCategory(cluster.category),
        memberNeedIds: [...cluster.memberNeedIds].sort(),
        participatingOrganizations: [...cluster.participatingOrganizations].sort(),
        geographies: [...cluster.geographies].sort(),
        requiredCapabilities: uniqueStrings(cluster.requestedCapabilities),
        indicativeBudget: cluster.budgetEnvelope
      },
      funder,
      deliveryPartners: topPartners,
      readiness: {
        score: readiness,
        interpretation: readiness === null ? "partner_evidence_missing"
          : readiness >= 75 ? "strong_candidate_for_human_review"
          : readiness >= 50 ? "partial_candidate_for_human_review" : "limited_candidate_for_human_review",
        components: {
          verifiedFunderAlignment: funder.alignmentScore,
          evidencedPartnerCapability: partnerFit
        },
        disclaimer: "A discovery and coordination signal only. It is not funding availability, eligibility, an award probability, procurement approval, partner endorsement, or consent."
      },
      lifecycle: {
        status: "candidate_for_human_review",
        fundingStatus: "not_funded",
        participantApproval: "required_from_each_organization",
        funderEngagement: "not_contacted",
        partnerEngagement: "not_contacted"
      },
      requiredReviews: [
        "confirm_need_cluster_with_each_originating_organization",
        "verify_funder_programme_is_current_and_open",
        "assess_legal_and_geographic_eligibility",
        "validate_budget_currency_and_cost_basis",
        "complete_partner_due_diligence_and_conflict_checks",
        "obtain_explicit_consent_before_any_external_engagement"
      ]
    };
  }).sort((a, b) =>
    (b.readiness.score ?? -1) - (a.readiness.score ?? -1)
    || b.funder.alignmentScore - a.funder.alignmentScore
    || a.funder.signalId.localeCompare(b.funder.signalId)
  );

  return {
    ok: true,
    algorithmVersion: "opportunity-formation-v1",
    candidateCount: Math.min(maxCandidates, candidates.length),
    candidates: candidates.slice(0, maxCandidates),
    excluded: {
      funderSignalsBelowThreshold: funderResult.ranked.length - funders.length,
      deliveryPartnersBelowThreshold: partnerResult.ranked.length - deliveryPartners.length,
      unverifiedFunderSignals: fundingSignals.length - funderResult.ranked.length,
      ineligiblePartnerProfiles: partnerResult.excluded
    },
    warnings,
    policy: {
      noAutomaticFundingClaims: true,
      noAutomaticEligibilityClaims: true,
      noExternalContact: true,
      consentRequiredBeforeEngagement: true
    }
  };
}
