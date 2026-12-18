const NEED_CATEGORIES = Object.freeze([
  "agriculture", "climate", "digital_inclusion", "education", "energy",
  "governance", "health", "housing", "humanitarian", "mobility",
  "research", "water", "other"
]);
const SHARING_SCOPES = new Set(["private", "consortium", "public"]);
const ISO_CURRENCY = /^[A-Z]{3}$/;
const ISO_COUNTRY = /^[A-Z]{2}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const MAX_TAGS = 30;
const MAX_GEOGRAPHIES = 30;
const CATEGORY_ALIASES = Object.freeze({
  agriculture: ["زراعة", "الزراعة", "tarım", "tarim"],
  climate: ["مناخ", "المناخ", "iklim"],
  digital_inclusion: ["الشمول الرقمي", "شمول رقمي", "dijital kapsayıcılık"],
  education: ["تعليم", "التعليم", "eğitim"],
  energy: ["طاقة", "الطاقة", "enerji"],
  governance: ["حوكمة", "الحوكمة", "yönetişim"],
  health: ["صحة", "الصحة", "sağlık"],
  housing: ["إسكان", "الاسكان", "konut"],
  humanitarian: ["إنساني", "إنسانية", "insani"],
  mobility: ["تنقل", "التنقل", "hareketlilik"],
  research: ["بحث", "البحث", "araştırma"],
  water: ["مياه", "المياه", "su"],
  other: ["أخرى", "diğer"]
});
const CONCEPT_ALIASES = Object.freeze({
  "water treatment": ["معالجة المياه", "تنقية المياه", "su arıtma", "su arıtımı"],
  "rural health": ["الصحة الريفية", "صحة الريف", "kırsal sağlık"],
  "digital inclusion": ["الشمول الرقمي", "شمول رقمي", "dijital kapsayıcılık"],
  "renewable energy": ["الطاقة المتجددة", "yenilenebilir enerji"],
  "climate resilience": ["القدرة على التكيف مع المناخ", "iklim dayanıklılığı"],
  "food security": ["الأمن الغذائي", "gıda güvenliği"],
  "rural education": ["التعليم الريفي", "kırsal eğitim"]
});

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const cleanText = value => typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
function canonicalizeConceptText(value) {
  let normalized = cleanText(value).toLowerCase();
  const aliases = Object.entries(CONCEPT_ALIASES)
    .flatMap(([canonical, values]) => values.map(alias => [alias.toLowerCase(), canonical]))
    .sort((a, b) => b[0].length - a[0].length);
  for (const [alias, canonical] of aliases) {
    const pattern = new RegExp("(^|[^\\p{L}\\p{N}])" + alias.replace(/ /g, "\\s+") + "(?=$|[^\\p{L}\\p{N}])", "giu");
    normalized = normalized.replace(pattern, "$1" + canonical);
  }
  return normalized;
}
function canonicalCategory(value) {
  const normalized = cleanText(value).toLowerCase();
  if (NEED_CATEGORIES.includes(normalized)) return normalized;
  for (const [canonical, aliases] of Object.entries(CATEGORY_ALIASES)) {
    if (aliases.some(alias => cleanText(alias).toLowerCase() === normalized)) return canonical;
  }
  return null;
}
const uniqueStrings = values => [...new Set(values.map(canonicalizeConceptText).filter(Boolean))].sort();
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = value => Math.round((value + Number.EPSILON) * 1000) / 1000;

function tokenize(value) {
  return new Set(canonicalizeConceptText(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(token => token.length > 2));
}

function jaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

function overlapRatio(left = [], right = []) {
  const a = new Set(uniqueStrings(left));
  const b = new Set(uniqueStrings(right));
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / Math.min(a.size, b.size);
}

function validEvidence(evidence) {
  if (!isRecord(evidence)) return false;
  try {
    const url = new URL(evidence.sourceUrl);
    const observedAtValid = evidence.observedAt == null
      || (typeof evidence.observedAt === "string" && Number.isFinite(Date.parse(evidence.observedAt)));
    return url.protocol === "https:" && SHA256.test(evidence.contentHash || "")
      && ["official", "research", "first_party", "other"].includes(evidence.sourceType)
      && observedAtValid;
  } catch {
    return false;
  }
}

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

function isShareable(need, audience) {
  if (!isRecord(need) || typeof need.id !== "string" || typeof need.organizationId !== "string"
    || !need.organizationId || !canonicalCategory(need.category)
    || !Array.isArray(need.geographies) || !Array.isArray(need.requestedCapabilities)) return false;
  const allowed = audience === "network" ? ["public", "consortium"] : ["public"];
  return allowed.includes(need.sharingScope)
    && need.status === "submitted"
    && Array.isArray(need.evidence)
    && need.evidence.some(item => item.reviewStatus === "verified" && validEvidence(item));
}

function compareNeeds(left, right) {
  if (canonicalCategory(left.category) !== canonicalCategory(right.category)) return 0;
  const geography = overlapRatio(left.geographies, right.geographies);
  if (geography === 0 && !left.geographies.includes("GLOBAL") && !right.geographies.includes("GLOBAL")) return 0;
  const capability = overlapRatio(left.requestedCapabilities, right.requestedCapabilities);
  const textSimilarity = jaccard(
    tokenize(left.title + " " + left.problemStatement),
    tokenize(right.title + " " + right.problemStatement)
  );
  const score = round((geography * 0.2) + (capability * 0.45) + (textSimilarity * 0.35));
  return score >= 0.34 ? score : 0;
}

/**
 * Forms candidate clusters from explicitly shareable, evidence-verified needs.
 * It is deterministic and explainable; it does not claim semantic certainty.
 */
export function clusterUnfundedNeeds(needs, { audience = "public", threshold = 0.34 } = {}) {
  if (!Array.isArray(needs)) return { ok: false, errors: ["needs_must_be_array"] };
  if (!["public", "network"].includes(audience)) return { ok: false, errors: ["invalid_graph_audience"] };
  if (!Number.isFinite(threshold) || threshold < 0.2 || threshold > 1) return { ok: false, errors: ["invalid_similarity_threshold"] };

  const eligible = needs.filter(need => isShareable(need, audience));
  const parent = eligible.map((_, index) => index);
  const organizationsByRoot = eligible.map(need => new Set([need.organizationId]));
  const find = index => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (a, b) => {
    const rootA = find(a), rootB = find(b);
    if (rootA === rootB) return false;
    for (const organizationId of organizationsByRoot[rootA]) {
      if (organizationsByRoot[rootB].has(organizationId)) return false;
    }
    parent[rootB] = rootA;
    for (const organizationId of organizationsByRoot[rootB]) organizationsByRoot[rootA].add(organizationId);
    return true;
  };
  const pairScores = [];
  for (let i = 0; i < eligible.length; i += 1) {
    for (let j = i + 1; j < eligible.length; j += 1) {
      if (eligible[i].organizationId === eligible[j].organizationId) continue;
      const score = compareNeeds(eligible[i], eligible[j]);
      if (score >= threshold) {
        const merged = union(i, j);
        pairScores.push({ leftId: eligible[i].id, rightId: eligible[j].id, similarity: score, merged });
      }
    }
  }

  const groups = new Map();
  eligible.forEach((need, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(need);
  });

  const clusters = [...groups.values()]
    .filter(group => new Set(group.map(need => need.organizationId)).size >= 2)
    .map(group => {
      const categories = [...new Set(group.map(need => canonicalCategory(need.category)))];
      const geographies = [...new Set(group.flatMap(need => need.geographies))].sort();
      const capabilities = uniqueStrings(group.flatMap(need => need.requestedCapabilities));
      const knownBudgets = group.map(need => need.budget).filter(Boolean);
      const currencies = [...new Set(knownBudgets.map(budget => budget.currency))];
      const budgetEnvelope = knownBudgets.length === group.length && currencies.length === 1
        ? {
            currency: currencies[0],
            minimum: round(knownBudgets.reduce((sum, budget) => sum + budget.minimum, 0)),
            maximum: round(knownBudgets.reduce((sum, budget) => sum + budget.maximum, 0)),
            coverage: 1,
            method: "sum_of_member_estimates_no_fx_conversion"
          }
        : {
            currency: null,
            minimum: null,
            maximum: null,
            coverage: round(knownBudgets.length / group.length),
            method: "incomplete_or_mixed_currency_estimates"
          };
      return {
        category: categories[0],
        memberNeedIds: group.map(need => need.id).sort(),
        participatingOrganizations: [...new Set(group.map(need => need.organizationId))].sort(),
        needCount: group.length,
        geographies,
        requestedCapabilities: capabilities,
        budgetEnvelope,
        evidenceVerifiedCount: group.reduce((count, need) => count + need.evidence.filter(item => item.reviewStatus === "verified").length, 0),
        status: "candidate_cluster",
        disclaimer: "A candidate grouping for human review, not proof that the needs are identical or that funding is available."
      };
    })
    .sort((a, b) => b.needCount - a.needCount || a.category.localeCompare(b.category));

  return { ok: true, audience, eligibleNeedCount: eligible.length, clusters, pairScores };
}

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

  for (const partner of partners) {
    if (!isRecord(partner) || typeof partner.id !== "string" || !partner.id
      || typeof partner.organizationId !== "string" || !partner.organizationId
      || typeof partner.name !== "string" || cleanText(partner.name).length < 2
      || !Array.isArray(partner.capabilities) || !Array.isArray(partner.sectors)
      || !Array.isArray(partner.geographies)
      || partner.capabilities.length > MAX_TAGS || partner.sectors.length > MAX_TAGS
      || partner.geographies.length > MAX_GEOGRAPHIES || partner.id.length > 128
      || partner.organizationId.length > 128 || cleanText(partner.name).length > 180) {
      excluded.push({ partnerId: isRecord(partner) && typeof partner.id === "string" ? partner.id : null, reason: "invalid_partner_profile" });
      continue;
    }
    let reason = null;
    if (partner.operationalStatus !== "active") reason = "partner_not_active";
    else if (participating.has(partner.organizationId)) reason = "already_participating";
    else if (partner.conflictStatus !== "declared_none") reason = "conflict_disclosure_required";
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
