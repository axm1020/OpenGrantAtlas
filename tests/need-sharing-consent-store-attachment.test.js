import test from "node:test";
import assert from "node:assert/strict";
import { attachNeedRepository } from "../src/store/domains/needs/repository.js";

test("needs repository attaches submission, sharing-consent, and consortium-invitation persistence methods", () => {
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
    "listNeedSharingConsents",
    "inviteNeedConsortiumPartner",
    "respondToNeedConsortiumInvitation",
    "revokeNeedConsortiumInvitation",
    "listNeedConsortiumInvitations",
    "listIncomingNeedConsortiumInvitations"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
