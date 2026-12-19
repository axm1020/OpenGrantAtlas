import { isRecord, canonicalCategory, overlapRatio, tokenize, jaccard, round, uniqueStrings, validEvidence } from "./shared.js";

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
