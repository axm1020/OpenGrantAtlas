import test from "node:test";
import assert from "node:assert/strict";
import { validateProject, validateOpportunity } from "../src/validation.js";
import { scoreOpportunity } from "../src/matching.js";

const opportunity = {
  themes: ["open-source", "privacy", "infrastructure"],
  applicantTypes: ["company"],
  requirements: ["All funded software must be open source"]
};

test("rejects malformed project payloads", () => {
  assert.equal(validateProject(null).ok, false);
  assert.equal(validateProject([]).ok, false);
});

test("drops client-supplied geography verification fields", () => {
  const parsed = validateProject({ geographyEvidence: { verified: true, source: "fake" } });
  assert.equal(parsed.ok, true);
  assert.equal("geographyEvidence" in parsed.value, false);
});

test("only HTTPS evidence references are accepted", () => {
  const parsed = validateProject({ evidence: [
    { type: "demo", reference: "javascript:alert(1)" },
    { type: "budget", reference: "https://example.org/budget.pdf" }
  ]});
  assert.equal(parsed.value.evidence.length, 1);
});

test("license SPDX identifier is required for open-source points", () => {
  const project = validateProject({ openSource: true, licenseSpdx: "", applicantType: "company" }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.equal(result.reasons.find(x => x.criterion === "open_source_alignment").points, 0);
});

test("a client cannot award geography points", () => {
  const project = validateProject({ geographyEvidence: { verified: true, source: "official" } }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.ok(result.blockers.includes("geographic_eligibility_requires_official_review"));
  assert.equal(result.reasons.some(x => x.criterion === "geography" && x.points > 0), false);
});

test("duplicate themes and evidence cannot inflate match", () => {
  const project = validateProject({
    themes: ["privacy", "privacy", "privacy"],
    evidence: [
      { type: "demo", reference: "https://example.org/demo" },
      { type: "demo", reference: "https://example.org/demo" }
    ]
  }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.ok(result.score <= 100);
  assert.equal(result.reasons.find(x => x.criterion === "documentary_readiness").evidence[0], "1 unique HTTPS evidence reference(s)");
});
test("evidence URLs are normalized, deduplicated, and reject embedded credentials", () => {
  const result = validateProject({
    evidence: [
      { type: "demo", reference: "https://example.org/demo#section" },
      { type: "budget", reference: "https://example.org/demo" },
      { type: "private", reference: "https://user:pass@example.org/private" },
      { type: "invalid", reference: "http://example.org/insecure" }
    ]
  });
  assert.equal(result.value.evidence.length, 1);
  assert.equal(result.value.evidence[0].reference, "https://example.org/demo");
});

test("evidence URLs reject private address literals and reserved internal hosts", () => {
  const result = validateProject({
    evidence: [
      { type: "private-ip", reference: "https://127.0.0.1/private" },
      { type: "internal-host", reference: "https://service.internal/private" },
      { type: "public", reference: "https://example.org/public" }
    ]
  });
  assert.equal(result.value.evidence.length, 1);
  assert.equal(result.value.evidence[0].reference, "https://example.org/public");
});


test("application links are normalized only when they are safe public HTTPS URLs", () => {
  const result = validateOpportunity({
    id: "grant-1",
    name: "Example grant",
    sourceUrl: "https://funder.example.org/programme",
    applicationUrl: "https://apply.example.org/form#start"
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.applicationUrl, "https://apply.example.org/form");
});

test("unsafe application links are discarded without invalidating the official source", () => {
  for (const applicationUrl of [
    "http://apply.example.org/form",
    "https://user:pass@apply.example.org/form",
    "https://127.0.0.1/form",
    "https://service.internal/form",
    "https://apply.example.org:8443/form"
  ]) {
    const result = validateOpportunity({
      id: "grant-1",
      name: "Example grant",
      sourceUrl: "https://funder.example.org/programme",
      applicationUrl
    });
    assert.equal(result.ok, true, applicationUrl);
    assert.equal(result.value.applicationUrl, null, applicationUrl);
  }
});


test("deadline urgency is exposed separately from project-fit scoring", () => {
  const project = validateProject({ themes: ["privacy"], applicantType: "company" }).value;
  const now = new Date("2026-12-17T12:00:00.000Z");
  const closing = scoreOpportunity(project, { ...opportunity, deadline: "2026-12-20" }, { now });
  const expired = scoreOpportunity(project, { ...opportunity, deadline: "2026-12-16" }, { now });
  assert.equal(closing.timing.urgency, "closing_soon");
  assert.equal(closing.timing.daysRemaining, 3);
  assert.equal(expired.timing.urgency, "expired");
  assert.equal(expired.timing.daysRemaining, -1);
  assert.equal(closing.score, expired.score);
});

test("deadline signal handles missing and malformed dates without inventing urgency", () => {
  const noDeadline = scoreOpportunity({}, { ...opportunity, deadline: null });
  const invalid = scoreOpportunity({}, { ...opportunity, deadline: "2026-02-30" });
  assert.deepEqual(noDeadline.timing, { urgency: "no_deadline", deadlineDate: null, daysRemaining: null });
  assert.deepEqual(invalid.timing, { urgency: "invalid_deadline", deadlineDate: null, daysRemaining: null });
});


test("absence of an explicit open-source requirement is neutral, not a scoring penalty", () => {
  const project = validateProject({ themes: ["privacy"], applicantType: "company" }).value;
  const result = scoreOpportunity(project, {
    themes: ["privacy"],
    applicantTypes: ["company"],
    requirements: []
  });
  const reason = result.reasons.find(item => item.criterion === "open_source_alignment");
  assert.equal(reason.points, 20);
  assert.deepEqual(reason.evidence, ["no explicit open-source requirement recorded"]);
});
