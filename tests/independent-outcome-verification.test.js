import test from "node:test";
import assert from "node:assert/strict";
import {
  createEvaluatorAppointmentSnapshot,
  assessIndependentVerificationReadiness,
  createIndependentVerificationRecord
} from "../src/independent-outcome-verification.js";

const owner = "123e4567-e89b-42d3-a456-426614174001";
const partner = "123e4567-e89b-42d3-a456-426614174002";
const evaluator = "123e4567-e89b-42d3-a456-426614174003";
const workspace = "323e4567-e89b-42d3-a456-426614174001";
const evidenceHash = "a".repeat(64);

function appointment() {
  return createEvaluatorAppointmentSnapshot({
    workspaceId: workspace,
    evaluatorOrganizationId: evaluator,
    partyOrganizationIds: [owner, partner],
    independenceDeclaration: "The evaluator has no ownership, delivery, funding, or governance role in this execution workspace.",
    conflictDisclosure: { financialInterests: [], priorEngagements: [], relatedParties: [] }
  });
}

function readyContext(overrides = {}) {
  const currentAppointment = appointment();
  return {
    appointment: currentAppointment,
    workspaceStatus: "active",
    evidenceSha256: evidenceHash,
    evidence: { id: "evidence-1", contentSha256: evidenceHash, reviewStatus: "accepted" },
    outcome: { evidenceId: "evidence-1" },
    authorizationEvents: [
      { id: "1", evaluatorOrganizationId: evaluator, authorizingOrganizationId: owner, appointmentSnapshotSha256: currentAppointment.appointmentSnapshotSha256, action: "authorized", createdAt: "2026-12-18T10:00:00Z" },
      { id: "2", evaluatorOrganizationId: evaluator, authorizingOrganizationId: partner, appointmentSnapshotSha256: currentAppointment.appointmentSnapshotSha256, action: "authorized", createdAt: "2026-12-18T10:01:00Z" }
    ],
    ...overrides
  };
}

test("creates deterministic appointment snapshots and excludes execution parties as evaluators", () => {
  const first = appointment();
  const second = createEvaluatorAppointmentSnapshot({
    workspaceId: workspace,
    evaluatorOrganizationId: evaluator,
    partyOrganizationIds: [partner, owner],
    independenceDeclaration: "The evaluator has no ownership, delivery, funding, or governance role in this execution workspace.",
    conflictDisclosure: { relatedParties: [], priorEngagements: [], financialInterests: [] }
  });
  assert.equal(first.appointmentSnapshotSha256, second.appointmentSnapshotSha256);
  assert.throws(() => createEvaluatorAppointmentSnapshot({
    workspaceId: workspace, evaluatorOrganizationId: owner, partyOrganizationIds: [owner, partner],
    independenceDeclaration: "The evaluator has no ownership, delivery, funding, or governance role in this execution workspace.",
    conflictDisclosure: {}
  }), /independent/);
});

test("requires dual-party authorization bound to the same appointment snapshot", () => {
  const context = readyContext();
  assert.equal(assessIndependentVerificationReadiness(context).ready, true);
  const partial = assessIndependentVerificationReadiness({ ...context, authorizationEvents: context.authorizationEvents.slice(0, 1) });
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.missingAuthorizations, [partner]);
  const stale = assessIndependentVerificationReadiness({
    ...context,
    authorizationEvents: context.authorizationEvents.map(event => ({ ...event, appointmentSnapshotSha256: "f".repeat(64) }))
  });
  assert.equal(stale.ready, false);
});

test("honors latest revocations and blocks unaccepted or hash-mismatched evidence", () => {
  const context = readyContext();
  const revoked = assessIndependentVerificationReadiness({
    ...context,
    authorizationEvents: [...context.authorizationEvents, {
      id: "3", evaluatorOrganizationId: evaluator, authorizingOrganizationId: partner,
      appointmentSnapshotSha256: context.appointment.appointmentSnapshotSha256,
      action: "revoked", createdAt: "2026-12-18T10:02:00Z"
    }]
  });
  assert.equal(revoked.ready, false);
  assert.equal(revoked.missingAuthorizations.includes(partner), true);
  assert.equal(assessIndependentVerificationReadiness({
    ...context, evidence: { ...context.evidence, reviewStatus: "pending" }
  }).evidenceHashValid, false);
  assert.equal(assessIndependentVerificationReadiness({ ...context, evidenceSha256: "b".repeat(64) }).ready, false);
});

test("requires active or completed workspace and emits bounded immutable verification records", () => {
  const context = readyContext({ workspaceStatus: "cancelled" });
  assert.equal(assessIndependentVerificationReadiness(context).workspaceEligible, false);
  const record = createIndependentVerificationRecord({
    decision: "inconclusive",
    evidenceSha256: evidenceHash,
    appointmentSnapshotSha256: appointment().appointmentSnapshotSha256,
    methodology: "Independent document sampling, source reconciliation, and metric recomputation against the stated measurement period.",
    findings: "The reported output is partially supported, but the available source evidence does not establish the complete claimed result.",
    limitations: "The evaluator could not independently contact all beneficiaries or inspect the complete underlying source population.",
    verifiedMetricValue: 17.5,
    verifiedUnit: "households"
  });
  assert.equal(Object.isFrozen(record), true);
  assert.equal(record.verifiedMetricValue, 17.5);
  assert.throws(() => createIndependentVerificationRecord({ ...record, decision: "verified", methodology: "short" }), /Methodology/);
});
