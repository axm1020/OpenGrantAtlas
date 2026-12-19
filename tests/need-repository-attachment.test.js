import test from "node:test";
import assert from "node:assert/strict";
import { attachNeedRepository } from "../src/store/domains/needs/repository.js";

test("need repository facade attaches submission, consent, and invitation methods", () => {
  class PostgresStore {}
  attachNeedRepository(PostgresStore, {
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
    assert.equal(typeof PostgresStore.prototype[method], "function", method);
  }
});
