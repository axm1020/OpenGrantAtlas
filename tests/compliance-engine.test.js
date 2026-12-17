import test from "node:test";
import assert from "node:assert/strict";
import { assessGrantCompliance, COMPLIANCE_RULESETS } from "../src/compliance-engine.js";

test("requires explicit federal-award scope before applying US Uniform Guidance tasks", () => {
  const unknown = assessGrantCompliance({ jurisdiction: "US_FEDERAL", actor: "recipient" });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.scopeStatus, "scope_confirmation_required");
  assert.equal(unknown.tasks.length, 0);
  const no = assessGrantCompliance({ jurisdiction: "US_FEDERAL", actor: "recipient", context: { federalAward: false } });
  assert.equal(no.scopeStatus, "outside_federal_award_scope");
});

test("builds US recipient obligations with conditional subaward and procurement controls", () => {
  const result = assessGrantCompliance({
    jurisdiction: "US_FEDERAL",
    actor: "recipient",
    context: { federalAward: true, hasSubawards: true, hasProcurement: false, awardClosing: false }
  });
  assert.equal(result.ok, true);
  assert.ok(result.tasks.some(task => task.id === "us-subrecipient-monitoring" && task.applicability === "applicable"));
  assert.ok(result.tasks.some(task => task.id === "us-procurement" && task.applicability === "not_applicable"));
  assert.ok(result.tasks.every(task => task.humanReviewRequired));
});

test("keeps unknown conditional facts unresolved rather than assuming not applicable", () => {
  const result = assessGrantCompliance({
    jurisdiction: "US_FEDERAL",
    actor: "recipient",
    context: { federalAward: true }
  });
  assert.equal(result.summary.needsConfirmation, 3);
  assert.equal(result.readiness, "scope_confirmation_required");
});

test("does not allow a self-declared not-applicable status without reviewer approval", () => {
  const result = assessGrantCompliance({
    jurisdiction: "US_FEDERAL",
    actor: "recipient",
    context: { federalAward: true, hasSubawards: true, hasProcurement: true, awardClosing: true },
    taskStatuses: { "us-subrecipient-monitoring": { status: "not_applicable" } }
  });
  const task = result.tasks.find(item => item.id === "us-subrecipient-monitoring");
  assert.equal(task.status, "needs_review");
  assert.equal(task.invalidNotApplicableClaim, true);
  assert.equal(result.readiness, "not_assessed");
});

test("allows a reviewed not-applicable decision to be excluded from readiness numerator", () => {
  const result = assessGrantCompliance({
    jurisdiction: "US_FEDERAL",
    actor: "recipient",
    context: { federalAward: true, hasSubawards: true, hasProcurement: true, awardClosing: true },
    taskStatuses: { "us-subrecipient-monitoring": { status: "not_applicable", reviewerApprovedNotApplicable: true } }
  });
  const task = result.tasks.find(item => item.id === "us-subrecipient-monitoring");
  assert.equal(task.invalidNotApplicableClaim, false);
  assert.equal(task.readinessContribution, null);
});

test("provides UK grant-maker duties but does not misapply them to recipients", () => {
  const maker = assessGrantCompliance({
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "general_grant" }
  });
  assert.equal(maker.tasks.length, 7);
  assert.ok(maker.tasks.some(task => task.id === "uk-maker-due-diligence"));
  const recipient = assessGrantCompliance({
    jurisdiction: "UK_GOVERNMENT", actor: "recipient",
    context: { awardType: "general_grant" }
  });
  assert.deepEqual(recipient.tasks.map(task => task.id), ["uk-recipient-agreement"]);
  assert.equal(recipient.tasks[0].sourceUrl, null);
});

test("excludes UK formula grants and grant-in-aid from the general-grants ruleset", () => {
  for (const awardType of ["formula_grant", "grant_in_aid"]) {
    const result = assessGrantCompliance({
      jurisdiction: "UK_GOVERNMENT", actor: "grant_maker", context: { awardType }
    });
    assert.equal(result.scopeStatus, "outside_this_general_grants_ruleset");
    assert.equal(result.tasks.length, 0);
  }
});

test("requires UK award-type confirmation and validates inputs", () => {
  const unknown = assessGrantCompliance({
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker", context: { awardType: "unknown" }
  });
  assert.equal(unknown.scopeStatus, "scope_confirmation_required");
  assert.equal(assessGrantCompliance({ jurisdiction: "EU", actor: "recipient" }).ok, false);
  assert.equal(assessGrantCompliance(null).ok, false);
});

test("marks evidence pack ready only after all applicable tasks are marked complete", () => {
  const input = {
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker", context: { awardType: "general_grant" }
  };
  const initial = assessGrantCompliance(input);
  const taskStatuses = Object.fromEntries(initial.tasks.map(task => [task.id, { status: "complete" }]));
  const completed = assessGrantCompliance({ ...input, taskStatuses });
  assert.equal(completed.summary.readinessPercent, 100);
  assert.equal(completed.readiness, "evidence_pack_ready_for_human_review");
});

test("ruleset versions and primary sources are explicit", () => {
  assert.match(COMPLIANCE_RULESETS.US_FEDERAL.version, /2cfr200/);
  assert.match(COMPLIANCE_RULESETS.US_FEDERAL.source, /^https:\/\/www\.ecfr\.gov/);
  assert.match(COMPLIANCE_RULESETS.UK_GOVERNMENT.source, /^https:\/\/www\.gov\.uk/);
});
