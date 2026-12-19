import test from "node:test";
import assert from "node:assert/strict";
import { attachNeedSharingConsentRepository } from "../src/store/domains/needs/repository.js";

test("need sharing consent repository attaches grant, revoke, and list methods", () => {
  class FakeStore {}
  attachNeedSharingConsentRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {}
  });
  for (const method of [
    "grantNeedSharingConsent",
    "revokeNeedSharingConsent",
    "listNeedSharingConsents"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
