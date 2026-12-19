import { isRecord, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, ISO_COUNTRY, cleanText, canonicalCategory, overlapRatio, round, uniqueStrings } from "./shared.js";

function verifiedPartnerEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > 50) return [];
  return evidence.filter(item => {
    if (!isRecord(item) || item.reviewStatus !== "verified" || !SHA256.test(item.contentHash || "")
      || !["official", "research", "first_party"].includes(item.sourceType)) return false;
    try {
      const url = new URL(item.sourceUrl);
      const observedAtValid = item.observedAt == null
        || (typeof item.observedAt === "string" && Number.isFinite(Date.parse(item.observedAt)));
      return url.protocol === "https:" && !url.username && !url.password && observedAtValid;
    } catch {
      return false;
    }
  });
}

/**
 * Ranks independently evidenced delivery-partner profiles against a reviewed
 * candidate cluster. This is capability fit only: it does not establish legal
 * eligibility, procurement suitability, availability, endorsement, or consent.
 *
 * Profiles must be supplied by an authenticated, tenant-authorized registry;
 * this pure function deliberately performs no cross-tenant data access.
 */
export function rankDeliveryPartners(cluster, partners) {
  if (!isRecord(cluster) || cluster.status !== "candidate_cluster"
    || !canonicalCategory(cluster.category)
    || !Array.isArray(cluster.geographies)
    || !Array.isArray(cluster.requestedCapabilities)
    || !Array.isArray(cluster.participatingOrganizations)
    || cluster.participatingOrganizations.length < 2
    || !Array.isArray(partners) || partners.length > 500) {
    return { ok: false, errors: ["candidate_cluster_and_bounded_partner_list_required"] };
  }

  const requiredCapabilities = uniqueStrings(cluster.requestedCapabilities);
  const targetGeographies = [...new Set(cluster.geographies.map(value => cleanText(value).toUpperCase()))];
  const participating = new Set(cluster.participatingOrganizations);
  const ranked = [];
  const excluded = [];
  const seenOrganizations = new Set();

  for (const partner of partners) {
    if (!isRecord(partner) || typeof partner.id !== "string" || !partner.id
      || typeof partner.organizationId !== "string" || !partner.organizationId
      || typeof partner.name !== "string" || cleanText(partner.name).length < 2
      || !Array.isArray(partner.capabilities) || !Array.isArray(partner.sectors)
      || !Array.isArray(partner.geographies)
      || partner.capabilities.length > MAX_TAGS || partner.sectors.length > MAX_TAGS
      || partner.geographies.length > MAX_GEOGRAPHIES || partner.id.length > 128
      || partner.organizationId.length > 128 || cleanText(partner.name).length > 180
      || partner.capabilities.some(value => typeof value !== "string" || cleanText(value).length === 0 || cleanText(value).length > 64)
      || partner.sectors.some(value => !canonicalCategory(value))
      || partner.geographies.some(value => {
        const geography = cleanText(value).toUpperCase();
        return geography !== "GLOBAL" && !ISO_COUNTRY.test(geography);
      })
      || partner.id.trim() !== partner.id || partner.organizationId.trim() !== partner.organizationId) {
      excluded.push({ partnerId: isRecord(partner) && typeof partner.id === "string" ? partner.id : null, reason: "invalid_partner_profile" });
      continue;
    }
    let reason = null;
    if (seenOrganizations.has(partner.organizationId)) reason = "duplicate_organization_profile";
    else seenOrganizations.add(partner.organizationId);
    if (!reason && partner.operationalStatus !== "active") reason = "partner_not_active";
    if (!reason && participating.has(partner.organizationId)) reason = "already_participating";
    if (!reason && partner.conflictStatus !== "declared_none") reason = "conflict_disclosure_required";
    const evidence = verifiedPartnerEvidence(partner.evidence);
    if (!reason && evidence.length === 0) reason = "verified_capability_evidence_required";
    if (reason) {
      excluded.push({ partnerId: partner.id, reason });
      continue;
    }

    const capabilityFit = overlapRatio(requiredCapabilities, partner.capabilities);
    const sectorFit = (partner.sectors || []).some(value => canonicalCategory(value) === canonicalCategory(cluster.category)) ? 1 : 0;
    const partnerGeographies = partner.geographies.map(value => cleanText(value).toUpperCase());
    const geographyFit = partnerGeographies.includes("GLOBAL")
      ? 1
      : overlapRatio(targetGeographies, partnerGeographies);
    const evidenceQuality = Math.min(1, evidence.reduce((score, item) =>
      score + (item.sourceType === "official" ? 1 : item.sourceType === "research" ? 0.8 : 0.6), 0) / 2);
    const components = {
      capabilityAlignment: round(capabilityFit * 40),
      sectorAlignment: round(sectorFit * 25),
      geographyAlignment: round(geographyFit * 25),
      evidenceStrength: round(evidenceQuality * 10)
    };
    const fitScore = Object.values(components).reduce((sum, value) => sum + value, 0);
    ranked.push({
      partnerId: partner.id,
      organizationId: partner.organizationId,
      name: cleanText(partner.name),
      fitScore,
      components,
      matchedCapabilities: requiredCapabilities.filter(value => uniqueStrings(partner.capabilities).includes(value)),
      evidenceCount: evidence.length,
      evidenceSources: evidence.map(item => ({
        sourceUrl: new URL(item.sourceUrl).toString(),
        contentHash: item.contentHash.toLowerCase(),
        sourceType: item.sourceType,
        observedAt: item.observedAt ?? null
      })),
      reviewRequired: ["legal_eligibility", "procurement", "capacity_and_availability", "conflict_of_interest", "participant_consent"],
      interpretation: fitScore >= 75 ? "strong_capability_alignment"
        : fitScore >= 50 ? "partial_capability_alignment" : "limited_capability_alignment",
      disclaimer: "A prioritisation signal based on supplied, verified evidence; not an endorsement, eligibility decision, procurement assessment, or confirmation of availability."
    });
  }

  ranked.sort((a, b) => b.fitScore - a.fitScore || a.partnerId.localeCompare(b.partnerId));
  return {
    ok: true,
    algorithmVersion: "delivery-partner-fit-v1",
    ranked,
    excluded,
    scoring: {
      capabilityAlignment: 40,
      sectorAlignment: 25,
      geographyAlignment: 25,
      evidenceStrength: 10
    },
    disclaimer: "Partner fit scores rank declared capabilities and evidence only. Human due diligence and explicit participant consent remain mandatory."
  };
}


/**
 * Composes verified funder signals and evidenced delivery capabilities into
 * reviewable opportunity-formation candidates. No funding commitment,
 * eligibility decision, or partner consent is inferred by this function.
