import { COMPLIANCE_CONDITIONS, COMPLIANCE_RULESETS } from "./compliance-rulesets.js";

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const VALID_STATUSES = new Set(["complete", "in_progress", "missing", "not_applicable"]);
const STATUS_WEIGHT = Object.freeze({ complete: 1, in_progress: 0.5, missing: 0, not_applicable: null });

function assessRule(rule, context, supplied) {
  const applies = COMPLIANCE_CONDITIONS[rule.condition](context);
  const applicability = applies === true ? "applicable" : applies === false ? "not_applicable" : "needs_confirmation";
  const status = supplied?.status && VALID_STATUSES.has(supplied.status) ? supplied.status : "not_assessed";
  const approvedNotApplicable = supplied?.reviewerApprovedNotApplicable === true;
  const invalidNotApplicable = status === "not_applicable" && !approvedNotApplicable;
  const effectiveStatus = invalidNotApplicable ? "needs_review" : status;
  const score = applicability === "not_applicable" && status === "not_assessed"
    ? null
    : status === "not_applicable" && approvedNotApplicable
      ? null
      : STATUS_WEIGHT[status] ?? null;
  return {
    id: rule.id,
    title: rule.title,
    actor: rule.actor,
    citation: rule.citation,
    sourceUrl: rule.actor === "recipient" && rule.id === "uk-recipient-agreement"
      ? null
      : context.rulesetSource,
    applicability,
    status: effectiveStatus,
    reviewerApprovedNotApplicable: approvedNotApplicable,
    invalidNotApplicableClaim: invalidNotApplicable,
    weight: rule.weight,
    readinessContribution: score === null ? null : score * rule.weight,
    requiredEvidence: [...rule.requiredEvidence],
    humanReviewRequired: true
  };
}

/**
 * Produces a source-linked operational checklist, not a legal compliance opinion.
 * Rules are jurisdiction- and actor-specific. Conditional requirements remain
 * unresolved until the applicant confirms the relevant facts. A user cannot
 * self-exempt from a rule without a recorded reviewer approval.
 */
export function assessGrantCompliance(input = {}) {
  if (!isRecord(input)) return { ok: false, errors: ["input_must_be_object"] };
  const errors = [];
  if (!["US_FEDERAL", "UK_GOVERNMENT"].includes(input.jurisdiction)) errors.push("unsupported_jurisdiction");
  if (!["recipient", "grant_maker"].includes(input.actor)) errors.push("unsupported_actor");
  if (!isRecord(input.context ?? {})) errors.push("context_must_be_object");
  if (!isRecord(input.taskStatuses ?? {})) errors.push("taskStatuses_must_be_object");
  if (errors.length) return { ok: false, errors };

  const ruleset = COMPLIANCE_RULESETS[input.jurisdiction];
  const context = input.context ?? {};
  if (input.jurisdiction === "UK_GOVERNMENT") {
    if (!["general_grant", "formula_grant", "grant_in_aid", "unknown"].includes(context.awardType)) {
      return { ok: false, errors: ["unsupported_uk_award_type"] };
    }
    if (context.awardType === "formula_grant" || context.awardType === "grant_in_aid") {
      return {
        ok: true,
        ruleset: ruleset.title,
        rulesetVersion: ruleset.version,
        scopeStatus: "outside_this_general_grants_ruleset",
        tasks: [],
        summary: { total: 0, applicable: 0, needsConfirmation: 0, completed: 0, missing: 0, inProgress: 0 },
        readiness: "not_assessed",
        notice: "The selected award type is outside the GovS 015 general-grants minimum-requirements guidance represented by this ruleset. Check the applicable framework and local guidance."
      };
    }
    if (context.awardType === "unknown" || !context.awardType) {
      return {
        ok: true,
        ruleset: ruleset.title,
        rulesetVersion: ruleset.version,
        scopeStatus: "scope_confirmation_required",
        tasks: [],
        summary: { total: 0, applicable: 0, needsConfirmation: 0, completed: 0, missing: 0, inProgress: 0 },
        readiness: "not_assessed",
        notice: "Confirm whether this is an Exchequer-funded general grant before applying this ruleset."
      };
    }
  }

  if (input.jurisdiction === "US_FEDERAL" && context.federalAward !== true) {
    return {
      ok: true,
      ruleset: ruleset.title,
      rulesetVersion: ruleset.version,
      scopeStatus: context.federalAward === false ? "outside_federal_award_scope" : "scope_confirmation_required",
      tasks: [],
      summary: { total: 0, applicable: 0, needsConfirmation: 0, completed: 0, missing: 0, inProgress: 0 },
      readiness: "not_assessed",
      notice: "Confirm that the award is subject to 2 CFR Part 200 and check agency-specific deviations and the award terms."
    };
  }

  const applicableRules = ruleset.rules.filter(rule => rule.actor === input.actor);
  const tasks = applicableRules.map(rule => assessRule(rule, {
    ...context,
    rulesetSource: ruleset.source
  }, input.taskStatuses?.[rule.id]));

  const applicable = tasks.filter(task => task.applicability === "applicable");
  const needsConfirmation = tasks.filter(task => task.applicability === "needs_confirmation");
  const completed = applicable.filter(task => task.status === "complete");
  const missing = applicable.filter(task => task.status === "missing" || task.status === "needs_review");
  const inProgress = applicable.filter(task => task.status === "in_progress");
  const weighted = applicable.filter(task => task.readinessContribution !== null);
  const denominator = weighted.reduce((sum, task) => sum + task.weight, 0);
  const numerator = weighted.reduce((sum, task) => sum + task.readinessContribution, 0);
  const readinessPercent = denominator > 0 ? Math.round((numerator / denominator) * 100) : null;

  const readiness = applicable.length === 0 || tasks.some(task => task.status === "needs_review")
    ? "not_assessed"
    : needsConfirmation.length > 0
      ? "scope_confirmation_required"
      : missing.length > 0 || inProgress.length > 0
        ? "evidence_incomplete"
        : applicable.every(task => task.status === "complete")
          ? "evidence_pack_ready_for_human_review"
          : "not_assessed";

  return {
    ok: true,
    ruleset: ruleset.title,
    rulesetVersion: ruleset.version,
    sourceUrl: ruleset.source,
    sourceAsOf: ruleset.sourceAsOf,
    scopeStatus: "in_scope_candidate",
    tasks,
    summary: {
      total: tasks.length,
      applicable: applicable.length,
      needsConfirmation: needsConfirmation.length,
      completed: completed.length,
      missing: missing.length,
      inProgress: inProgress.length,
      readinessPercent
    },
    readiness,
    notice: "This checklist is an operational aid, not a legal compliance determination. Confirm applicability against the current regulation, agency deviations, scheme guidance and executed award terms. Every task requires human review."
  };
}

export { COMPLIANCE_RULESETS };
