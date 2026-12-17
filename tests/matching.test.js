import test from "node:test";
import assert from "node:assert/strict";
import { scoreOpportunity } from "../src/matching.js";
import { validateProject } from "../src/validation.js";

const opportunity = {
  themes: ["open-source", "infrastructure", "privacy"],
  applicantTypes: ["company"],
  requirements: ["All software must be open source"]
};

test("theme overlap contributes to explainable fit", () => {
  const project = validateProject({ themes: ["open-source", "privacy", "infrastructure"] }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.equal(result.reasons.find(x => x.criterion === "theme_alignment").points, 40);
});

test("applicant type comparison is case insensitive", () => {
  const project = validateProject({ applicantType: "COMPANY" }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.equal(result.reasons.find(x => x.criterion === "applicant_type_alignment").points, 20);
});

test("open-source score requires commitment and SPDX licence", () => {
  const missing = validateProject({ openSource: true }).value;
  assert.equal(scoreOpportunity(missing, opportunity).reasons.find(x => x.criterion === "open_source_alignment").points, 0);
  const declared = validateProject({ openSource: true, licenseSpdx: "AGPL-3.0-or-later" }).value;
  assert.equal(scoreOpportunity(declared, opportunity).reasons.find(x => x.criterion === "open_source_alignment").points, 20);
});

test("open-source commitment does not earn points when the programme has no recorded open-source criterion", () => {
  const project = validateProject({ openSource: true, licenseSpdx: "AGPL-3.0-or-later" }).value;
  const result = scoreOpportunity(project, { themes: ["privacy"], applicantTypes: ["company"], requirements: [] });
  assert.equal(result.reasons.find(x => x.criterion === "open_source_alignment").points, 0);
});

test("client supplied geography claims never award eligibility points", () => {
  const project = validateProject({ geographyEvidence: { verified: true, source: "forged" } }).value;
  const result = scoreOpportunity(project, opportunity);
  assert.ok(result.blockers.includes("geographic_eligibility_requires_official_review"));
  assert.equal(result.reasons.some(x => x.criterion === "geography" && x.points > 0), false);
});

test("only unique HTTPS evidence references contribute to readiness", () => {
  const project = validateProject({ evidence: [
    { type: "demo", reference: "https://example.org/demo" },
    { type: "demo", reference: "https://example.org/demo" },
    { type: "budget", reference: "javascript:alert(1)" }
  ] }).value;
  assert.equal(project.evidence.length, 1);
  assert.equal(scoreOpportunity(project, opportunity).reasons.find(x => x.criterion === "documentary_readiness").points, 7);
});

test("malformed input fails closed and unknown criteria do not award points", () => {
  assert.equal(validateProject(null).ok, false);
  assert.equal(validateProject([]).ok, false);
  assert.equal(scoreOpportunity({}, {}).score, 0);
  assert.equal(scoreOpportunity({ openSource: false }, {}).reasons.find(x => x.criterion === "open_source_alignment").points, 0);
});

test("scores remain within 0..100 and disclaim legal eligibility", () => {
  const result = scoreOpportunity(validateProject({
    themes: ["open-source", "infrastructure", "privacy"],
    applicantType: "company",
    openSource: true,
    licenseSpdx: "AGPL-3.0-or-later",
    evidence: [
      { type: "demo", reference: "https://example.org/demo" },
      { type: "budget", reference: "https://example.org/budget" },
      { type: "roadmap", reference: "https://example.org/roadmap" }
    ]
  }).value, opportunity);
  assert.equal(result.score, 100);
  assert.match(result.disclaimer, /not a legal eligibility decision/i);
});