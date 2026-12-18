import { createHash } from "node:crypto";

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
