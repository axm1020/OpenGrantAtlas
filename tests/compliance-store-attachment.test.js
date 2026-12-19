import test from "node:test";
import assert from "node:assert/strict";
import { attachComplianceRepository } from "../src/store/domains/compliance/repository.js";

test("compliance repository attaches assessment, task, evidence, and operations methods", () => {
  class FakeStore {}
  attachComplianceRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {},
    canonicalJson(value) { return JSON.stringify(value); }
  });
  for (const method of [
    "createComplianceAssessment",
    "listComplianceAssessments",
    "getComplianceAssessment",
    "updateComplianceTask",
    "linkComplianceTaskEvidence",
    "listComplianceTaskEvidence",
    "reviewComplianceTaskEvidence",
    "getComplianceOperationsSummary"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
