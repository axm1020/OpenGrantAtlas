import test from "node:test";
import assert from "node:assert/strict";
import { attachCoalitionExecutionRepository } from "../src/store/domains/execution/repository.js";

test("coalition execution repository attaches the full lifecycle API to the compatibility facade", () => {
  class FakeStore {}
  attachCoalitionExecutionRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {},
    canonicalJson: value => JSON.stringify(value),
    createEvaluatorAppointmentSnapshot() { return {}; },
    createIndependentVerificationRecord() { return {}; },
    verifyAuditEvents() { return { valid: true }; }
  });
  for (const method of ["createCoalitionExecutionWorkspaceFromAgreement","listCoalitionExecutionWorkspaces","listCoalitionExecutionMilestones","createCoalitionExecutionMilestone","transitionCoalitionExecutionMilestone","submitCoalitionExecutionEvidence","reviewCoalitionExecutionEvidence","reportCoalitionExecutionOutcome","recordCoalitionExecutionEvaluatorAuthorization","recordCoalitionExecutionIndependentVerification","listCoalitionExecutionIndependentVerifications"]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
