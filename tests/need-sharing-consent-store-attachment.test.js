import test from "node:test";
import assert from "node:assert/strict";
import { attachNeedRepository } from "../src/store/domains/needs/repository.js";

test("needs repository attaches submission and sharing-consent persistence methods", () => {
  class FakeStore {}
  attachNeedRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {}
  });
  for (const method of [
    "createUnfundedNeed",
    "listUnfundedNeeds",
    "grantNeedSharingConsent",
    "revokeNeedSharingConsent",
    "listNeedSharingConsents"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
