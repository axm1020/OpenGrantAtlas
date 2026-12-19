import test from "node:test";
import assert from "node:assert/strict";
import { attachPartnerRepository } from "../src/store/domains/partners/repository.js";

test("partner repository composes profile, capacity, invitation, scope-agreement, and reservation methods", () => {
  class FakeStore {}
  attachPartnerRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {},
    canonicalJson(value) { return JSON.stringify(value); }
  });
  for (const method of [
    "listPartnerProfileVerificationHistory",
    "getPartnerProfile",
    "upsertPartnerProfile",
    "listDiscoverablePartnerProfiles",
    "declarePartnerCapacity",
    "withdrawPartnerCapacity",
    "listPartnerCapacity",
    "createPartnerConflictDisclosure",
    "listPartnerConflictDisclosures",
    "createOpportunityPartnerInvitation",
    "getOpportunityPartnerInvitation",
    "listOpportunityPartnerInvitations",
    "transitionOpportunityPartnerInvitation",
    "createOpportunityPartnerScopeProposal",
    "transitionOpportunityPartnerScopeProposal",
    "getOpportunityPartnerScopeProposal",
    "listOpportunityPartnerScopeProposals",
    "createOpportunityPartnerScopeAgreement",
    "getOpportunityPartnerScopeAgreement",
    "transitionOpportunityPartnerScopeAgreement",
    "createPartnerCapacityReservation",
    "transitionPartnerCapacityReservation",
    "getPartnerCapacityReservation",
    "listPartnerCapacityReservations"
  ]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
