import test from "node:test";
import assert from "node:assert/strict";
import { attachFunderLifecycle } from "../src/store/domains/funders/repository.js";

test("funder lifecycle repository attaches engagement, commitment, and disbursement methods", () => {
  class FakeStore {}
  attachFunderLifecycle(FakeStore, { appendAuditEvent: async () => ({ id: "audit-event" }) });
  for (const method of [
    "createFunderEngagement", "listFunderEngagements", "transitionFunderEngagement", "getFunderEngagement",
    "createFundingCommitment", "listFundingCommitments", "transitionFundingCommitment", "getFundingCommitment",
    "createFundingDisbursement", "listFundingDisbursements", "transitionFundingDisbursement", "getFundingDisbursement"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
