import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { rankNeedDeliveryPartners } from "../src/delivery-matching.js";

const asOf = new Date("2026-12-18T12:00:00.000Z");
const need = {
  id: "need-1",
  status: "submitted",
  category: "water",
  geographies: ["TR"],
  requestedCapabilities: ["water treatment", "rural distribution"],
  evidence: [{ reviewStatus: "verified" }]
};

function capacity(overrides = {}) {
  return {
    organizationId: "org-1",
    publicName: "Water Systems Cooperative",
    websiteUrl: "https://example.org",
    verificationStatus: "verified",
    networkVisibility: "discoverable",
    shareWithNetwork: true,
    profileCapabilities: ["water treatment", "rural distribution"],
    profileSectors: ["water and sanitation"],
    profileGeographies: ["TR"],
    declarationId: "capacity-1",
    capability: "water treatment",
    sector: "water",
    geography: "TR",
    capacityQuantity: "4",
    capacityUnit: "teams",
    windowStart: "2026-12-01T00:00:00.000Z",
    windowEnd: "2027-03-01T00:00:00.000Z",
    ...overrides
  };
}

test("ranks exact capability, sector, geography, and active capacity fit transparently", () => {
  const result = rankNeedDeliveryPartners(need, [capacity()], { asOf });
  assert.equal(result.ok, true);
  assert.equal(result.algorithmVersion, "delivery-fit-v1");
  assert.equal(result.matchCount, 1);
  assert.equal(result.matches[0].matchScore, 88.75);
  assert.deepEqual(result.matches[0].matchedCapabilities, ["water treatment", "rural distribution"]);
  assert.deepEqual(result.matches[0].capacityDeclaredCapabilities, ["water treatment"]);
  assert.deepEqual(result.matches[0].capacityMatchedCapabilities, ["water treatment"]);
  assert.deepEqual(result.matches[0].uncoveredBySharedCapacity, ["rural distribution"]);
  assert.equal(result.matches[0].availabilityStatus, "available_now");
  assert.equal(result.matches[0].scoreComponents.capabilityCoverage, 33.75);
  assert.equal(result.matches[0].scoreComponents.geographicFit, 25);
  assert.equal(result.matches[0].scoreComponents.capacityTiming, 15);
  assert.ok(result.matches[0].limitations.some(item => item.includes("not a reservation")));
});

test("does not infer sector alignment when the need category is missing", () => {
  for (const category of ["", "   ", undefined]) {
    const result = rankNeedDeliveryPartners({ ...need, category }, [capacity()], { asOf });
    assert.equal(result.matchCount, 1);
    assert.equal(result.matches[0].scoreComponents.sectorAlignment, 0);
    assert.equal(result.matches[0].sectorAlignment, "unconfirmed");
    assert.equal(result.matches[0].matchScore, 73.75);
  }
});

test("scores partial capability coverage and upcoming capacity without implying current availability", () => {
  const result = rankNeedDeliveryPartners(need, [capacity({
    profileCapabilities: ["water treatment"],
    profileSectors: ["environmental services"],
    profileGeographies: ["GLOBAL"],
    geography: "GLOBAL",
    sector: "environment",
    windowStart: "2027-01-10T00:00:00.000Z"
  })], { asOf });
  assert.equal(result.matchCount, 1);
  assert.equal(result.matches[0].availabilityStatus, "upcoming");
  assert.equal(result.matches[0].matchedCapabilities.length, 1);
  assert.equal(result.matches[0].missingCapabilities.length, 1);
  assert.ok(result.matches[0].matchScore < 100);
});

test("excludes private, unverified, expired, distant, capability-mismatched, and geography-mismatched capacity", () => {
  const records = [
    capacity({ organizationId: "private", shareWithNetwork: false }),
    capacity({ organizationId: "unverified", verificationStatus: "pending_review" }),
    capacity({ organizationId: "expired", windowEnd: "2026-12-17T00:00:00.000Z" }),
    capacity({ organizationId: "distant", windowStart: "2027-08-01T00:00:00.000Z" }),
    capacity({ organizationId: "wrong-capability", profileCapabilities: ["construction"] , capability: "construction" }),
    capacity({ organizationId: "wrong-geography", profileGeographies: ["US"], geography: "US" })
  ];
  const result = rankNeedDeliveryPartners(need, records, { asOf });
  assert.equal(result.matchCount, 0);
});

test("requires submitted demand, verified evidence, and explicit requested capabilities", () => {
  assert.equal(rankNeedDeliveryPartners({ ...need, status: "draft" }, [capacity()], { asOf }).blocker, "need_must_be_submitted");
  assert.equal(rankNeedDeliveryPartners({ ...need, evidence: [] }, [capacity()], { asOf }).blocker, "verified_need_evidence_required");
  assert.equal(rankNeedDeliveryPartners({ ...need, requestedCapabilities: [] }, [capacity()], { asOf }).blocker, "requested_capabilities_required");
});

test("returns one best capacity declaration per partner and deterministic ordering", () => {
  const result = rankNeedDeliveryPartners(need, [
    capacity({ organizationId: "org-b", publicName: "Beta", declarationId: "b1", windowStart: "2027-01-20T00:00:00.000Z" }),
    capacity({ organizationId: "org-a", publicName: "Alpha", declarationId: "a1" }),
    capacity({ organizationId: "org-a", publicName: "Alpha", declarationId: "a2", profileCapabilities: ["water treatment"] })
  ], { asOf });
  assert.equal(result.matchCount, 2);
  assert.deepEqual(result.matches.map(item => item.organizationId), ["org-a", "org-b"]);
  assert.equal(result.matches[0].capacity.declarationId, "a1");
});

test("rejects malformed inputs and bounds result size", () => {
  assert.equal(rankNeedDeliveryPartners(need, [], { asOf, limit: 101 }).ok, false);
  assert.equal(rankNeedDeliveryPartners(need, {}, { asOf }).ok, false);
});


test("network capacity projection exposes only verified discoverable opt-in declarations", async () => {
  const migration = await readFile(new URL("../db/migrations/034_public_partner_capacity_directory.sql", import.meta.url), "utf8");
  const runtimeRole = await readFile(new URL("../db/bootstrap/runtime-role.sql", import.meta.url), "utf8");
  const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
  const [openapiRoot, deliveryPartnerPaths] = await Promise.all([
  readFile(new URL("../openapi.yaml", import.meta.url), "utf8"),
  readFile(new URL("../openapi/paths/part-04.yaml", import.meta.url), "utf8")
]);
const openapi = openapiRoot + "\n" + deliveryPartnerPaths;
  assert.match(migration, /capacity\.share_with_network = true/);
  assert.match(migration, /p\.network_visibility = 'discoverable'/);
  assert.match(migration, /p\.verification_status = 'verified'/);
  assert.match(migration, /capacity\.window_end > now\(\)/);
  assert.match(migration, /ALTER VIEW partner_capacity_directory_public OWNER TO opengrant_concept_governor/);
  assert.match(migration, /GRANT SELECT \(id, declaration_id, organization_id/);
  assert.match(runtimeRole, /GRANT SELECT ON partner_capacity_directory_public TO opengrant_runtime/);
  assert.match(server, /matchDeliveryPartnersForNeed/);
  assert.match(openapi, /\/api\/needs\/\{needId\}\/delivery-partners:/);
});
