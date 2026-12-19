import test from "node:test";
import assert from "node:assert/strict";
import { attachNetworkDiscoveryRepository } from "../src/store/domains/network/repository.js";

test("network discovery repository attaches shared need, matching, insight, and match-run methods", () => {
  class FakeStore {}
  attachNetworkDiscoveryRepository(FakeStore, {
    assertUuid() {}, appendAuditEvent() {}, assessNeedReadiness() {}, rankNeedDeliveryPartners() {}
  });
  for (const method of [
    "listSharedNeeds", "matchDeliveryPartnersForNeed",
    "listPublicNetworkInsights", "recordMatchRun"
  ]) assert.equal(typeof FakeStore.prototype[method], "function", method);
});
