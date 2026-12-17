import test from "node:test";
import assert from "node:assert/strict";
import {
  validateNeedSubmission,
  clusterUnfundedNeeds,
  rankFundingSignals,
  createFundingProgramConcept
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
