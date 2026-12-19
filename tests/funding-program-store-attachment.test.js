import test from "node:test";
import assert from "node:assert/strict";
import { attachFundingProgramRepository } from "../src/store/domains/funding-programs/repository.js";

test("funding program repository attaches candidate, amendment, and approval lifecycle methods", () => {
  class FakeStore {}
  attachFundingProgramRepository(FakeStore, {
    assertUuid() {}, appendAuditEvent() {}, canonicalJson(value) { return JSON.stringify(value); },
    createSourceSetAmendmentSnapshot() {}, summarizeSourceSetAmendmentApprovals() {}
  });
  for (const method of [
    "createFundingProgramConcept", "reviseFundingProgramConcept",
    "createFundingProgramConceptSourceAmendment", "listFundingProgramConceptSourceAmendments",
    "recordFundingProgramConceptSourceAmendmentDecision", "listFundingProgramConcepts",
    "recordFundingProgramConceptApproval"
  ]) assert.equal(typeof FakeStore.prototype[method], "function", method);
});
