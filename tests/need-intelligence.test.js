import test from "node:test";
import assert from "node:assert/strict";
import {
  validateNeedSubmission,
  clusterUnfundedNeeds,
  rankFundingSignals,
  createFundingProgramConcept,
  assessNeedReadiness,
  rankUnfundedNeeds
} from "../src/need-intelligence.js";

const hash = "a".repeat(64);
const evidence = [{ sourceUrl: "https://evidence.example.org/report", contentHash: hash, sourceType: "official", reviewStatus: "verified" }];
const need = (id, organizationId, overrides = {}) => ({
  id, organizationId, title: "Rural clinic clean water access",
  problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
  category: "health", geographies: ["KE"], requestedCapabilities: ["water treatment", "rural health", "solar pumping"],
  urgency: 5, beneficiaryEstimate: 12000, budget: { currency: "USD", minimum: 100000, maximum: 150000, basis: "Initial engineering and deployment estimate" },
  sharingScope: "public", status: "submitted", evidence, ...overrides
});

test("validates a need submission and preserves unknown financial data", () => {
  const result = validateNeedSubmission({
    title: "Rural clean water access",
    problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
    category: "health", geographies: ["ke"], requestedCapabilities: ["Water Treatment"],
    urgency: 5, beneficiaryEstimate: null, budget: null, sharingScope: "private"
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.budget, null);
  assert.equal(result.value.beneficiaryEstimate, null);
  assert.deepEqual(result.value.geographies, ["KE"]);
  assert.deepEqual(result.value.requestedCapabilities, ["water treatment"]);
});

test("submitters cannot self-verify their own evidence", () => {
  const result = validateNeedSubmission({
    title: "Rural clean water access",
    problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
    category: "health", geographies: ["KE"], requestedCapabilities: [],
    evidence: [{ sourceUrl: "https://evidence.example.org/report", contentHash: hash, sourceType: "official", reviewStatus: "verified" }]
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.evidence[0].reviewStatus, "pending");
  assert.equal(result.value.evidenceReadiness, "unverified");
});

test("need intake cannot grant public or consortium sharing without a separate consent event", () => {
  const result = validateNeedSubmission({
    title: "Rural clean water access",
    problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
    category: "health",
    geographies: ["KE"],
    requestedCapabilities: ["water treatment"],
    sharingScope: "public",
    evidence
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("sharing_consent_must_be_granted_separately"));
});

test("rejects malformed, insecure, and unverifiable evidence references", () => {
  const result = validateNeedSubmission({
    title: "Rural clean water access",
    problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
    category: "health", geographies: ["KE"], requestedCapabilities: [],
    evidence: [{ sourceUrl: "http://example.org/report", contentHash: "bad", sourceType: "official", reviewStatus: "verified" }]
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("evidence_records_invalid"));
});

test("normalizes Arabic and Turkish categories and capability phrases to shared concepts", () => {
  const submitted = validateNeedSubmission({
    title: "الوصول إلى مياه نظيفة",
    problemStatement: "تحتاج العيادات الريفية إلى أنظمة موثوقة لمعالجة المياه لحماية المرضى وتحسين الوقاية من العدوى.",
    category: "صحة",
    geographies: ["KE"],
    requestedCapabilities: ["معالجة المياه", "الصحة الريفية"],
    evidence
  });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.value.category, "health");
  assert.deepEqual(submitted.value.requestedCapabilities, ["rural health", "water treatment"]);

  const arabic = need("ar-need", "org-ar", {
    category: "الصحة",
    title: "الوصول إلى مياه نظيفة للعيادات الريفية",
    problemStatement: "تحتاج العيادات الريفية إلى أنظمة موثوقة لمعالجة المياه لحماية المرضى.",
    requestedCapabilities: ["معالجة المياه", "الصحة الريفية"]
  });
  const turkish = need("tr-need", "org-tr", {
    category: "sağlık",
    title: "Kırsal klinikler için temiz su erişimi",
    problemStatement: "Kırsal klinikler hastaları korumak için güvenilir su arıtma sistemlerine ihtiyaç duyuyor.",
    requestedCapabilities: ["su arıtma", "kırsal sağlık"]
  });
  const result = clusterUnfundedNeeds([arabic, turkish]);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].category, "health");
  assert.deepEqual(result.clusters[0].requestedCapabilities, ["rural health", "water treatment"]);
});

test("clusters verified shareable needs across distinct organizations", () => {
  const result = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]);
  assert.equal(result.ok, true);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].needCount, 2);
  assert.deepEqual(result.clusters[0].participatingOrganizations, ["org-1", "org-2"]);
  assert.equal(result.clusters[0].budgetEnvelope.minimum, 200000);
  assert.equal(result.clusters[0].budgetEnvelope.maximum, 300000);
});

test("never exposes private, draft, or unverified needs in public clusters", () => {
  const result = clusterUnfundedNeeds([
    need("public-1", "org-1"),
    need("private-2", "org-2", { sharingScope: "private" }),
    need("draft-3", "org-3", { status: "draft" }),
    need("unverified-4", "org-4", { evidence: [{ ...evidence[0], reviewStatus: "pending" }] })
  ]);
  assert.equal(result.eligibleNeedCount, 1);
  assert.equal(result.clusters.length, 0);
});

test("does not cluster duplicate submissions from the same organization", () => {
  const result = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-1")]);
  assert.equal(result.clusters.length, 0);
});

test("prevents transitive clusters from counting one organization more than once", () => {
  const result = clusterUnfundedNeeds([
    need("n1", "org-1"),
    need("n2", "org-2"),
    need("n3", "org-1")
  ]);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].needCount, 2);
  assert.equal(result.clusters[0].participatingOrganizations.length, 2);
  assert.ok(result.pairScores.some(pair => pair.merged === false));
});

test("keeps mixed-currency budgets unknown instead of silently converting", () => {
  const result = clusterUnfundedNeeds([
    need("n1", "org-1"),
    need("n2", "org-2", { budget: { currency: "EUR", minimum: 80000, maximum: 120000, basis: "Local estimate" } })
  ]);
  assert.equal(result.clusters[0].budgetEnvelope.currency, null);
  assert.equal(result.clusters[0].budgetEnvelope.minimum, null);
  assert.equal(result.clusters[0].budgetEnvelope.coverage, 1);
});

test("ranks only verified funder signals and labels the score as alignment, not probability", () => {
  const result = rankFundingSignals(need("n1", "org-1"), [
    { id: "s1", funderId: "f1", funderName: "Public Innovation Fund", priorityTags: ["water treatment", "rural health"], sectors: ["health"], geographies: ["KE"], sourceType: "official", sourceUrl: "https://funder.example.org/priorities", contentHash: hash, verificationStatus: "verified", evidenceAgeDays: 10 },
    { id: "s2", funderId: "f2", priorityTags: ["water"], sectors: ["health"], geographies: ["KE"], sourceType: "official", sourceUrl: "https://funder.example.org/other", contentHash: hash, verificationStatus: "pending", evidenceAgeDays: 10 }
  ]);
  assert.equal(result.ranked.length, 1);
  assert.equal(result.ranked[0].signalId, "s1");
  assert.ok(result.ranked[0].alignmentScore <= 100);
  assert.ok(result.ranked[0].notEvidenceOf.includes("award_probability"));
});

test("normalizes Arabic and Turkish funder sectors and priority tags", () => {
  const result = rankFundingSignals({
    category: "صحة",
    geographies: ["KE"],
    requestedCapabilities: ["معالجة المياه"]
  }, [{
    id: "signal-ar-tr",
    funderId: "funder-1",
    funderName: "Public Health Funder",
    priorityTags: ["su arıtma"],
    sectors: ["sağlık"],
    geographies: ["KE"],
    sourceType: "official",
    sourceUrl: "https://funder.example.org/priorities",
    contentHash: hash,
    verificationStatus: "verified",
    evidenceAgeDays: 0
  }]);
  assert.equal(result.ranked.length, 1);
  assert.equal(result.ranked[0].components.priorityAlignment, 35);
  assert.equal(result.ranked[0].components.sectorAlignment, 20);
});

test("creates a non-binding draft program concept from a cross-organization cluster", () => {
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const result = createFundingProgramConcept(cluster, { objective: "Deploy resilient water treatment across participating rural health facilities.", proposedDurationMonths: 24 });
  assert.equal(result.ok, true);
  assert.equal(result.concept.lifecycleState, "draft");
  assert.equal(result.concept.fundingStatus, "not_funded");
  assert.equal(result.concept.approvalRequiredFromAllParticipants, true);
});

test("refuses to create a program concept from a single-organization cluster", () => {
  const result = createFundingProgramConcept({ status: "candidate_cluster", needCount: 1, participatingOrganizations: ["org-1"] }, { objective: "A sufficiently long project objective for validation." });
  assert.equal(result.ok, false);
});


test("ranks delivery partners by evidenced capability, sector, and geography fit", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const result = rankDeliveryPartners(cluster, [
    {
      id: "partner-strong", organizationId: "org-3", name: "Regional Water Engineering",
      operationalStatus: "active", conflictStatus: "declared_none",
      capabilities: ["water treatment", "rural health"], sectors: ["health"], geographies: ["KE"],
      evidence: [{ sourceUrl: "https://partner.example.org/capability", contentHash: hash, sourceType: "official", reviewStatus: "verified" }]
    },
    {
      id: "partner-weak", organizationId: "org-4", name: "General Services Group",
      operationalStatus: "active", conflictStatus: "declared_none",
      capabilities: ["office administration"], sectors: ["education"], geographies: ["GLOBAL"],
      evidence: [{ sourceUrl: "https://partner.example.org/profile", contentHash: hash, sourceType: "research", reviewStatus: "verified" }]
    }
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.algorithmVersion, "delivery-partner-fit-v1");
  assert.equal(result.ranked[0].partnerId, "partner-strong");
  assert.ok(result.ranked[0].fitScore > result.ranked[1].fitScore);
  assert.equal(result.ranked[0].components.capabilityAlignment, 40);
  assert.ok(result.ranked[0].reviewRequired.includes("participant_consent"));
  assert.ok(result.ranked[0].disclaimer.includes("not an endorsement"));
});

test("excludes inactive, conflicted, participating, and unverified delivery partners", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const base = {
    name: "Candidate Partner", operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    evidence: [{ sourceUrl: "https://partner.example.org/profile", contentHash: hash, sourceType: "official", reviewStatus: "verified" }]
  };
  const result = rankDeliveryPartners(cluster, [
    { ...base, id: "inactive", organizationId: "org-3", operationalStatus: "suspended" },
    { ...base, id: "conflict", organizationId: "org-4", conflictStatus: "not_disclosed" },
    { ...base, id: "member", organizationId: "org-1" },
    { ...base, id: "unverified", organizationId: "org-5", evidence: [{ ...base.evidence[0], reviewStatus: "pending" }] }
  ]);
  assert.equal(result.ranked.length, 0);
  assert.deepEqual(result.excluded.map(item => item.reason).sort(), [
    "already_participating", "conflict_disclosure_required", "partner_not_active",
    "verified_capability_evidence_required"
  ]);
});

test("rejects malformed clusters and oversized partner candidate sets", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  assert.equal(rankDeliveryPartners({}, []).ok, false);
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  assert.deepEqual(rankDeliveryPartners(cluster, Array.from({ length: 501 }, () => ({}))).errors,
    ["candidate_cluster_and_bounded_partner_list_required"]);
});


test("does not accept unbounded or malformed partner evidence metadata", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const base = {
    name: "Evidence Candidate", operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment"], sectors: ["health"], geographies: ["KE"]
  };
  const tooMany = Array.from({ length: 51 }, (_, index) => ({
    sourceUrl: `https://partner.example.org/evidence/${index}`,
    contentHash: hash, sourceType: "official", reviewStatus: "verified"
  }));
  const malformedDate = [{
    sourceUrl: "https://partner.example.org/evidence",
    contentHash: hash, sourceType: "official", reviewStatus: "verified", observedAt: "not-a-date"
  }];
  const result = rankDeliveryPartners(cluster, [
    { ...base, id: "too-many", organizationId: "org-3", evidence: tooMany },
    { ...base, id: "bad-date", organizationId: "org-4", evidence: malformedDate }
  ]);
  assert.equal(result.ranked.length, 0);
  assert.deepEqual(result.excluded.map(item => item.reason), [
    "verified_capability_evidence_required",
    "verified_capability_evidence_required"
  ]);
});


test("builds reviewable opportunity-formation candidates from verified funder and partner evidence", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const signals = [{
    id: "signal-1", funderId: "funder-1", funderName: "Regional Innovation Fund",
    priorityTags: ["water treatment", "rural health"], sectors: ["health"], geographies: ["KE"],
    sourceType: "official", sourceUrl: "https://funder.example.org/programme",
    contentHash: hash, verificationStatus: "verified", evidenceAgeDays: 0
  }];
  const partners = [{
    id: "partner-1", organizationId: "org-3", name: "Water Systems Delivery",
    operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment", "rural health"], sectors: ["health"], geographies: ["KE"],
    evidence: [
      { sourceUrl: "https://partner.example.org/capability", contentHash: hash, sourceType: "official", reviewStatus: "verified" },
      { sourceUrl: "https://partner.example.org/deployments", contentHash: hash, sourceType: "official", reviewStatus: "verified" }
    ]
  }];
  const result = buildOpportunityFormationCandidates(cluster, signals, partners);
  assert.equal(result.ok, true);
  assert.equal(result.algorithmVersion, "opportunity-formation-v1");
  assert.equal(result.candidateCount, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.lifecycle.fundingStatus, "not_funded");
  assert.equal(candidate.lifecycle.funderEngagement, "not_contacted");
  assert.equal(candidate.readiness.score, 100);
  assert.equal(candidate.cluster.indicativeBudget.currency, "USD");
  assert.ok(candidate.requiredReviews.includes("obtain_explicit_consent_before_any_external_engagement"));
  assert.equal(result.policy.noAutomaticEligibilityClaims, true);
});

test("does not manufacture a combined readiness score when partner evidence is absent", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const signals = [{
    id: "signal-1", funderId: "funder-1", funderName: "Regional Innovation Fund",
    priorityTags: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    sourceType: "official", sourceUrl: "https://funder.example.org/programme",
    contentHash: hash, verificationStatus: "verified", evidenceAgeDays: 10
  }];
  const result = buildOpportunityFormationCandidates(cluster, signals, []);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].readiness.score, null);
  assert.equal(result.candidates[0].readiness.interpretation, "partner_evidence_missing");
  assert.ok(result.warnings.includes("no_evidenced_delivery_partner_meets_threshold"));
});

test("excludes unverified funding signals from opportunity-formation candidates", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const result = buildOpportunityFormationCandidates(cluster, [{
    id: "unverified", funderId: "funder-1", funderName: "Unverified Fund",
    priorityTags: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    sourceType: "official", sourceUrl: "https://funder.example.org/programme",
    contentHash: hash, verificationStatus: "pending", evidenceAgeDays: 1
  }], []);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.excluded.unverifiedFunderSignals, 1);
  assert.ok(result.warnings.includes("no_verified_funder_signal_meets_threshold"));
});

test("rejects invalid opportunity-formation bounds and oversized source collections", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  assert.equal(buildOpportunityFormationCandidates(cluster, [], [], { maxCandidates: 0 }).ok, false);
  assert.equal(buildOpportunityFormationCandidates(cluster, Array.from({ length: 1001 }, () => ({})), []).ok, false);
});


test("rejects duplicate or missing stable funder signal identifiers", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const signal = {
    id: "duplicate", funderId: "funder-1", funderName: "Regional Innovation Fund",
    priorityTags: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    sourceType: "official", sourceUrl: "https://funder.example.org/programme",
    contentHash: hash, verificationStatus: "verified", evidenceAgeDays: 1
  };
  assert.deepEqual(buildOpportunityFormationCandidates(cluster, [signal, signal], []).errors,
    ["funding_signal_ids_must_be_unique_and_valid"]);
  const missingId = { ...signal };
  delete missingId.id;
  assert.deepEqual(buildOpportunityFormationCandidates(cluster, [missingId], []).errors,
    ["funding_signal_ids_must_be_unique_and_valid"]);
});


test("opportunity candidate identifiers are stable across input ordering", async () => {
  const { buildOpportunityFormationCandidates } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const signals = [{
    id: "stable-signal", funderId: "funder-1", funderName: "Stable Funder",
    priorityTags: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    sourceType: "official", sourceUrl: "https://funder.example.org/programme",
    contentHash: hash, verificationStatus: "verified", evidenceAgeDays: 0
  }];
  const partner = {
    id: "stable-partner", organizationId: "org-3", name: "Stable Partner",
    operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    evidence: [
      { sourceUrl: "https://partner.example.org/a", contentHash: hash, sourceType: "official", reviewStatus: "verified" },
      { sourceUrl: "https://partner.example.org/b", contentHash: hash, sourceType: "official", reviewStatus: "verified" }
    ]
  };
  const first = buildOpportunityFormationCandidates(cluster, signals, [partner]).candidates[0];
  const second = buildOpportunityFormationCandidates(cluster, [...signals].reverse(), [partner]).candidates[0];
  assert.match(first.candidateId, /^[a-f0-9]{64}$/);
  assert.equal(first.candidateId, second.candidateId);
});


test("rejects invalid partner taxonomy and geography rather than scoring malformed profiles", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const base = {
    name: "Malformed Partner", operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    evidence: [{ sourceUrl: "https://partner.example.org/profile", contentHash: hash, sourceType: "official", reviewStatus: "verified" }]
  };
  const result = rankDeliveryPartners(cluster, [
    { ...base, id: "bad-sector", organizationId: "org-3", sectors: ["unknown-sector"] },
    { ...base, id: "bad-country", organizationId: "org-4", geographies: ["NOT_A_COUNTRY"] },
    { ...base, id: "bad-capability", organizationId: "org-5", capabilities: ["x".repeat(65)] }
  ]);
  assert.equal(result.ranked.length, 0);
  assert.equal(result.excluded.length, 3);
  assert.ok(result.excluded.every(item => item.reason === "invalid_partner_profile"));
});

test("counts an organization only once in partner ranking", async () => {
  const { rankDeliveryPartners } = await import("../src/need-intelligence.js");
  const cluster = clusterUnfundedNeeds([need("n1", "org-1"), need("n2", "org-2")]).clusters[0];
  const base = {
    organizationId: "org-3", name: "Partner Duplicate",
    operationalStatus: "active", conflictStatus: "declared_none",
    capabilities: ["water treatment"], sectors: ["health"], geographies: ["KE"],
    evidence: [{ sourceUrl: "https://partner.example.org/profile", contentHash: hash, sourceType: "official", reviewStatus: "verified" }]
  };
  const result = rankDeliveryPartners(cluster, [
    { ...base, id: "profile-a" },
    { ...base, id: "profile-b", name: "Partner Duplicate Alternate" }
  ]);
  assert.equal(result.ranked.length, 1);
  assert.equal(result.excluded.length, 1);
  assert.equal(result.excluded[0].reason, "duplicate_organization_profile");
});

test("need readiness rewards independently corroborated and fresh evidence without treating urgency as proof", () => {
  const now = new Date("2026-12-18T00:00:00.000Z");
  const wellDocumented = need("ready-1", "org-1", {
    title: "Reliable clean water systems for rural clinics",
    problemStatement: "Rural clinics across underserved districts lack reliable clean water treatment and storage. This creates preventable infection risks, interrupts essential care, and increases the burden on patients and frontline health workers. The submitting organization has mapped affected facilities and documented current service interruptions.",
    requestedCapabilities: ["water treatment", "rural health", "solar pumping"],
    budget: { currency: "USD", minimum: 100000, maximum: 150000, basis: "Engineering, equipment, installation and first-year maintenance estimate." },
    beneficiaryEstimate: 12000, urgency: 2,
    evidence: [
      { ...evidence[0], sourceUrl: "https://ministry.example.org/report", observedAt: "2026-11-20T00:00:00.000Z" },
      { ...evidence[0], sourceUrl: "https://research.example.org/study", observedAt: "2026-10-20T00:00:00.000Z" },
      { ...evidence[0], sourceUrl: "https://clinic-network.example.org/data", observedAt: "2026-09-20T00:00:00.000Z" }
    ]
  });
  const assessed = assessNeedReadiness(wellDocumented, { now });
  assert.equal(assessed.ok, true);
  assert.equal(assessed.readinessScore, 100);
  assert.equal(assessed.evidence.distinctSourceHostCount, 3);
  assert.equal(assessed.selfReportedUrgency, 2);
  assert.ok(assessed.notEvidenceOf.includes("funding_availability"));
});

test("need readiness treats missing dates and unknown budgets as documentary gaps", () => {
  const now = new Date("2026-12-18T00:00:00.000Z");
  const result = assessNeedReadiness(need("partial-1", "org-1", { evidence: [{ ...evidence[0], observedAt: null }], budget: null, beneficiaryEstimate: null }), { now });
  assert.equal(result.ok, true);
  assert.equal(result.evidence.ageDays, null);
  assert.equal(result.components.evidenceFreshness, 0);
  assert.ok(result.gaps.includes("evidence_observation_date_missing"));
  assert.ok(result.gaps.includes("budget_basis_not_documented"));
  assert.ok(result.gaps.includes("beneficiary_estimate_not_documented"));
});

test("need ranking is stable, bounded, and excludes malformed records", () => {
  const now = new Date("2026-12-18T00:00:00.000Z");
  const input = [need("need-b", "org-2", { urgency: 5 }), need("need-a", "org-1", { urgency: 5 }), { id: "bad", organizationId: "org-3", evidence: "invalid" }];
  const first = rankUnfundedNeeds(input, { now, limit: 10 });
  const second = rankUnfundedNeeds([...input].reverse(), { now, limit: 10 });
  assert.equal(first.ok, true);
  assert.deepEqual(first.ranked.map(x => x.needId), second.ranked.map(x => x.needId));
  assert.deepEqual(first.ranked.map(x => x.needId), ["need-a", "need-b"]);
  assert.equal(first.excluded.length, 1);
  assert.equal(rankUnfundedNeeds(input, { now, limit: 0 }).ok, false);
});

test("future-dated evidence cannot increase freshness readiness", () => {
  const now = new Date("2026-12-18T00:00:00.000Z");
  const result = assessNeedReadiness(need("future-1", "org-1", {
    evidence: [{ ...evidence[0], observedAt: "2027-12-18T00:00:00.000Z" }]
  }), { now });
  assert.equal(result.evidence.ageDays, null);
  assert.equal(result.components.evidenceFreshness, 0);
});

test("readiness rejects incomplete records rather than ranking malformed data", () => {
  const result = assessNeedReadiness({ id: "missing-fields" });
  assert.equal(result.ok, false);
  const ranked = rankUnfundedNeeds([{ id: "missing-fields" }]);
  assert.equal(ranked.ranked.length, 0);
  assert.equal(ranked.excluded.length, 1);
});
