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
    assert.equal(result.scopeStatus, "outside_general_grants_minimum_requirements_scope");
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

test("supports task ownership, due dates, effort estimates, and transparent cost estimates", () => {
  const input = {
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "general_grant" }, currency: "GBP",
    taskStatuses: {
      "uk-maker-business-case": {
        status: "in_progress", owner: "Finance Lead", dueDate: "2027-02-15",
        estimatedHours: 12, hourlyRate: 45
      }
    }
  };
  const result = assessGrantCompliance(input);
  const task = result.tasks.find(item => item.id === "uk-maker-business-case");
  assert.equal(task.owner, "Finance Lead");
  assert.equal(task.dueDate, "2027-02-15");
  assert.equal(task.estimatedHours, 12);
  assert.equal(task.estimatedEffortCost, 540);
  assert.equal(task.currency, "GBP");
});

test("rejects malformed task dates, negative effort, and cost estimates without currency", () => {
  const base = {
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "general_grant" }
  };
  const invalidDate = assessGrantCompliance({
    ...base, taskStatuses: { "uk-maker-business-case": { dueDate: "2027-02-31" } }
  });
  assert.ok(invalidDate.errors.includes("taskStatuses.uk-maker-business-case_invalid_due_date"));
  const negative = assessGrantCompliance({
    ...base, taskStatuses: { "uk-maker-business-case": { estimatedHours: -1 } }
  });
  assert.ok(negative.errors.includes("taskStatuses.uk-maker-business-case_invalid_estimatedHours"));
  const noCurrency = assessGrantCompliance({
    ...base, taskStatuses: { "uk-maker-business-case": { estimatedHours: 2, hourlyRate: 30 } }
  });
  assert.ok(noCurrency.errors.includes("iso_currency_required_for_effort_cost"));
});

test("does not claim GovS 015 detailed general-grants requirements cover formula grants or grant-in-aid", () => {
  const result = assessGrantCompliance({
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "grant_in_aid" }
  });
  assert.equal(result.scopeStatus, "outside_general_grants_minimum_requirements_scope");
  assert.match(result.notice, /GovS 015 and other framework or local requirements may still apply/);
});

test("missing UK award type is treated as unknown scope, not an unsupported value", () => {
  const result = assessGrantCompliance({ jurisdiction: "UK_GOVERNMENT", actor: "grant_maker" });
  assert.equal(result.ok, true);
  assert.equal(result.scopeStatus, "scope_confirmation_required");
});

test("requires effort hours before accepting an hourly rate", () => {
  const result = assessGrantCompliance({
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "general_grant" },
    currency: "GBP",
    taskStatuses: { "uk-maker-business-case": { hourlyRate: 45 } }
  });
  assert.ok(result.errors.includes("taskStatuses.uk-maker-business-case_effort_hours_required_for_hourly_rate"));
});

test("rejects unknown task states and non-boolean reviewer approval flags", () => {
  const base = {
    jurisdiction: "UK_GOVERNMENT", actor: "grant_maker",
    context: { awardType: "general_grant" }
  };
  const invalidStatus = assessGrantCompliance({
    ...base, taskStatuses: { "uk-maker-business-case": { status: "approved_by_ai" } }
  });
  assert.ok(invalidStatus.errors.includes("taskStatuses.uk-maker-business-case_invalid_status"));
  const invalidApproval = assessGrantCompliance({
    ...base, taskStatuses: { "uk-maker-business-case": { status: "not_applicable", reviewerApprovedNotApplicable: "yes" } }
  });
  assert.ok(invalidApproval.errors.includes("taskStatuses.uk-maker-business-case_invalid_reviewer_approval"));
});
