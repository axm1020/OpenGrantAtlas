const CATEGORY_TERMS = Object.freeze({
  agriculture: ["agriculture", "agricultural", "farming", "food"],
  climate: ["climate", "environment", "resilience"],
  digital_inclusion: ["digital", "technology", "connectivity", "inclusion"],
  education: ["education", "learning", "training"],
  energy: ["energy", "renewable", "power"],
  governance: ["governance", "public policy", "civic"],
  health: ["health", "medical", "care"],
  housing: ["housing", "shelter", "construction"],
  humanitarian: ["humanitarian", "relief", "emergency"],
  mobility: ["mobility", "transport", "transit"],
  research: ["research", "science", "r&d"],
  water: ["water", "sanitation", "wastewater"]
});

const clean = value => typeof value === "string"
  ? value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ")
  : "";
const round = value => Math.round((value + Number.EPSILON) * 1000) / 1000;
const unique = values => [...new Set(values.map(clean).filter(Boolean))];

function tagMatches(requested, candidates) {
  const target = clean(requested);
  if (!target) return false;
  return candidates.some(value => {
    const candidate = clean(value);
    if (!candidate) return false;
    if (candidate === target) return true;
    if (Math.min(candidate.length, target.length) >= 5
      && (candidate.includes(target) || target.includes(candidate))) return true;
    const left = new Set(target.split(/[^a-z0-9\u0600-\u06ff]+/u).filter(token => token.length > 2));
    const right = new Set(candidate.split(/[^a-z0-9\u0600-\u06ff]+/u).filter(token => token.length > 2));
    if (!left.size || !right.size) return false;
    let common = 0;
    for (const token of left) if (right.has(token)) common += 1;
    return common / left.size >= 0.75;
  });
}

function geographyFit(needGeographies, partnerGeographies, capacityGeography) {
  const requested = new Set(needGeographies.map(value => clean(value).toUpperCase()));
  const profile = new Set(partnerGeographies.map(value => clean(value).toUpperCase()));
  const capacity = clean(capacityGeography).toUpperCase();
  if (!capacity || (!requested.size && !profile.size)) return 0;
  if (capacity === "GLOBAL" || profile.has("GLOBAL")) return 0.75;
  if (requested.has("GLOBAL")) return 0.75;
  return requested.has(capacity) && (profile.size === 0 || profile.has(capacity)) ? 1 : 0;
}

function sectorFit(category, sector, profileSectors) {
  const normalizedCategory = clean(category);
  if (!normalizedCategory) return 0;
  const terms = CATEGORY_TERMS[normalizedCategory] ?? [normalizedCategory];
  const candidates = [sector, ...profileSectors].map(clean).filter(Boolean);
  if (!candidates.length) return 0;
  if (candidates.some(candidate => terms.some(term => candidate === term || candidate.includes(term) || term.includes(candidate)))) return 1;
  const categoryTokens = new Set(terms.flatMap(term => term.split(/\s+/)).filter(token => token.length > 2));
  const candidateTokens = new Set(candidates.flatMap(term => term.split(/[^a-z0-9\u0600-\u06ff]+/u)).filter(token => token.length > 2));
  for (const token of categoryTokens) if (candidateTokens.has(token)) return 0.5;
  return 0;
}

function capacityTiming(windowStart, windowEnd, asOf) {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= asOf.getTime()
    || start > asOf.getTime() + 180 * 86_400_000) return null;
  const daysUntilStart = Math.max(0, Math.ceil((start - asOf.getTime()) / 86_400_000));
  if (start <= asOf.getTime()) return { score: 15, status: "available_now", daysUntilStart: 0 };
  if (daysUntilStart <= 30) return { score: 12, status: "upcoming", daysUntilStart };
  if (daysUntilStart <= 90) return { score: 8, status: "upcoming", daysUntilStart };
  return { score: 4, status: "upcoming", daysUntilStart };
}

/**
 * Ranks explicitly network-shared, time-bounded partner capacity against a submitted need.
 * Scores are deterministic fit signals, not guarantees, reservations, or endorsements.
 */
export function rankNeedDeliveryPartners(need, capacityRecords, {
  asOf = new Date(),
  limit = 20,
  minimumScore = 40
} = {}) {
  if (!need || typeof need !== "object" || Array.isArray(need)
    || !Array.isArray(capacityRecords) || !(asOf instanceof Date) || !Number.isFinite(asOf.getTime())
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !Number.isFinite(minimumScore) || minimumScore < 0 || minimumScore > 100) {
    return { ok: false, errors: ["invalid_delivery_matching_input"] };
  }
  if (need.status !== "submitted") {
    return { ok: true, matches: [], eligibleCapacityCount: 0, blocker: "need_must_be_submitted" };
  }
  const verifiedEvidenceCount = Array.isArray(need.evidence)
    ? need.evidence.filter(item => item?.reviewStatus === "verified").length
    : 0;
  if (verifiedEvidenceCount === 0) {
    return { ok: true, matches: [], eligibleCapacityCount: 0, blocker: "verified_need_evidence_required" };
  }
  const requestedCapabilities = unique(Array.isArray(need.requestedCapabilities) ? need.requestedCapabilities : []);
  if (requestedCapabilities.length === 0) {
    return { ok: true, matches: [], eligibleCapacityCount: 0, blocker: "requested_capabilities_required" };
  }
  const needGeographies = Array.isArray(need.geographies) ? need.geographies : [];
  const scored = [];
  for (const record of capacityRecords) {
    if (!record || typeof record !== "object"
      || typeof record.organizationId !== "string" || !record.organizationId
      || typeof record.publicName !== "string" || !record.publicName
      || record.verificationStatus !== "verified" || record.networkVisibility !== "discoverable"
      || record.shareWithNetwork !== true) continue;
    const timing = capacityTiming(record.windowStart, record.windowEnd, asOf);
    if (!timing) continue;
    const profileCapabilities = unique(Array.isArray(record.profileCapabilities) ? record.profileCapabilities : []);
    const matchedCapabilities = requestedCapabilities.filter(value => tagMatches(value, [...profileCapabilities, record.capability]));
    const profileMatchedCapabilities = requestedCapabilities.filter(value => tagMatches(value, profileCapabilities));
    const capacityDeclaredCapabilities = [record.capability].filter(Boolean);
    const capacityMatchedCapabilities = requestedCapabilities.filter(value => tagMatches(value, capacityDeclaredCapabilities));
    const uncoveredBySharedCapacity = requestedCapabilities.filter(value => !tagMatches(value, capacityDeclaredCapabilities));
    if (matchedCapabilities.length === 0 || capacityMatchedCapabilities.length === 0) continue;
    const profileCoverage = profileMatchedCapabilities.length / requestedCapabilities.length;
    const capacityCoverage = capacityMatchedCapabilities.length / requestedCapabilities.length;
    const geography = geographyFit(
      needGeographies,
      Array.isArray(record.profileGeographies) ? record.profileGeographies : [],
      record.geography
    );
    if (geography === 0) continue;
    const sector = sectorFit(
      need.category,
      record.sector,
      Array.isArray(record.profileSectors) ? record.profileSectors : []
    );
    const components = {
      capabilityCoverage: round((profileCoverage * 0.5 + capacityCoverage * 0.5) * 45),
      sectorAlignment: round(sector * 15),
      geographicFit: round(geography * 25),
      capacityTiming: timing.score
    };
    const score = round(Object.values(components).reduce((sum, value) => sum + value, 0));
    if (score < minimumScore) continue;
    const explanations = [
      matchedCapabilities.length === requestedCapabilities.length
        ? "All requested capabilities are represented in the verified partner profile or shared capacity declaration."
        : "Some requested capabilities are represented; the remaining capabilities need confirmation.",
      geography === 1
        ? "The declared capacity geography matches the need geography."
        : "The partner declares global or broadly applicable geographic coverage.",
      sector === 1
        ? "The partner profile or capacity declaration aligns with the need category."
        : sector === 0.5
          ? "The sector alignment is partial and should be confirmed."
          : "No direct sector alignment was found; capability and geography drove this match.",
      timing.status === "available_now"
        ? "The shared capacity window is active at the evaluation time."
        : "The shared capacity window starts in " + timing.daysUntilStart + " day(s).",
      uncoveredBySharedCapacity.length === 0
        ? "The shared capacity declaration covers every requested capability."
        : "The shared capacity declaration explicitly names " + capacityDeclaredCapabilities.join(", ") + "; confirm capacity for the other profile capabilities before engagement."
    ];
    scored.push({
      organizationId: record.organizationId,
      publicName: record.publicName,
      websiteUrl: record.websiteUrl ?? null,
      verificationStatus: record.verificationStatus,
      matchScore: score,
      scoreComponents: components,
      matchedCapabilities,
      missingCapabilities: requestedCapabilities.filter(value => !matchedCapabilities.includes(value)),
      capacityDeclaredCapabilities,
      capacityMatchedCapabilities,
      uncoveredBySharedCapacity,
      sectorAlignment: sector === 1 ? "aligned" : sector === 0.5 ? "partial" : "unconfirmed",
      availabilityStatus: timing.status,
      daysUntilStart: timing.daysUntilStart,
      capacity: {
        declarationId: record.declarationId,
        capability: record.capability,
        sector: record.sector,
        geography: record.geography,
        quantity: record.capacityQuantity,
        unit: record.capacityUnit,
        windowStart: record.windowStart,
        windowEnd: record.windowEnd
      },
      explanations,
      limitations: [
        "A shared capacity declaration is not a reservation, contract, or binding commitment.",
        "The match does not verify delivery outcomes, safeguarding, procurement eligibility, or financial standing."
      ]
    });
  }

  const bestByOrganization = new Map();
  for (const match of scored) {
    const current = bestByOrganization.get(match.organizationId);
    if (!current || match.matchScore > current.matchScore
      || (match.matchScore === current.matchScore && match.availabilityStatus === "available_now" && current.availabilityStatus !== "available_now")) {
      bestByOrganization.set(match.organizationId, match);
    }
  }
  const matches = [...bestByOrganization.values()]
    .sort((a, b) => b.matchScore - a.matchScore
      || (a.availabilityStatus === "available_now" ? 0 : 1) - (b.availabilityStatus === "available_now" ? 0 : 1)
      || a.publicName.localeCompare(b.publicName)
      || a.organizationId.localeCompare(b.organizationId))
    .slice(0, limit);
  return {
    ok: true,
    algorithmVersion: "delivery-fit-v1",
    asOf: asOf.toISOString(),
    eligibleCapacityCount: scored.length,
    matchCount: matches.length,
    matches,
    methodology: {
      capabilityCoverage: 45,
      capabilityCoverageBasis: "50% verified profile capability coverage, 50% explicitly shared capacity declaration coverage",
      sectorAlignment: 15,
      geographicFit: 25,
      capacityTiming: 15,
      minimumScore,
      deduplication: "best_capacity_declaration_per_organization"
    },
    disclaimer: "An explainable discovery shortlist, not a recommendation, availability guarantee, procurement decision, or assessment of organizational quality."
  };
}
