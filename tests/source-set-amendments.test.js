import test from "node:test";
import assert from "node:assert/strict";
import { createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals } from "../src/source-set-amendments.js";

const orgA = "123e4567-e89b-42d3-a456-426614174001";
const orgB = "123e4567-e89b-42d3-a456-426614174002";
const orgC = "123e4567-e89b-42d3-a456-426614174003";
const needA = "223e4567-e89b-42d3-a456-426614174001";
const needB = "223e4567-e89b-42d3-a456-426614174002";
const needC = "223e4567-e89b-42d3-a456-426614174003";
const baseHash = "a".repeat(64);

function amendment(overrides = {}) {
  return createSourceSetAmendmentSnapshot({
    expectedVersion: 3,
    baseSnapshotSha256: baseHash,
    sourceNeedIds: [needA, needC],
    sourceOrganizationIds: [orgA, orgC],
    reason: "Add a newly verified source need and its originating organization.",
    ...overrides
  }, {
    conceptId: "323e4567-e89b-42d3-a456-426614174001",
    version: 3,
    snapshotSha256: baseHash,
    title: "Community water resilience",
    concept: { outcome: "Reliable water access" },
    sourceNeedIds: [needA, needB],
    persistedSourceNeedOrganizations: [
      { needId: needA, organizationId: orgA },
      { needId: needB, organizationId: orgB },
      { needId: needC, organizationId: orgC }
    ]
  });
}

test("creates deterministic immutable source-set snapshots and exact membership deltas", () => {
  const first = amendment();
  const second = amendment({ sourceNeedIds: [needC, needA], sourceOrganizationIds: [orgB] });
  assert.equal(first.snapshotSha256, second.snapshotSha256);
  assert.deepEqual(first.addedNeedIds, [needC]);
  assert.deepEqual(first.removedNeedIds, [needB]);
  assert.deepEqual(first.addedOriginatorIds, [orgC]);
  assert.deepEqual(first.removedOriginatorIds, [orgB]);
  assert.deepEqual(first.requiredApproverOrganizationIds, [orgA, orgC]);
  assert.notDeepEqual(first.requiredApproverOrganizationIds, [orgB]);
  assert.match(first.revisionSnapshotSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.revisionSnapshotSha256, second.revisionSnapshotSha256);
  assert.equal(Object.isFrozen(first), true);
});

test("rejects stale versions, changed base snapshots, duplicate IDs, and no-op amendments", () => {
  assert.throws(() => amendment({ expectedVersion: 2 }), error => error.code === "SOURCE_SET_AMENDMENT_STALE_VERSION");
  assert.throws(() => amendment({ baseSnapshotSha256: "b".repeat(64) }), error => error.code === "SOURCE_SET_AMENDMENT_BASE_SNAPSHOT_MISMATCH");
  assert.throws(() => amendment({ sourceNeedIds: [needA, needA] }), /duplicates/);
  assert.throws(() => amendment({ sourceNeedIds: [needA, needB] }), /must change/);
});

test("requires every proposed originator and ignores events for stale snapshot hashes", () => {
  const item = amendment();
  const summary = summarizeSourceSetAmendmentApprovals(item, [
    { id: "1", organizationId: orgA, snapshotSha256: item.snapshotSha256, action: "approved", createdAt: "2026-12-18T10:00:00Z" },
    { id: "2", organizationId: orgB, snapshotSha256: item.snapshotSha256, action: "approved", createdAt: "2026-12-18T10:01:00Z" },
    { id: "3", organizationId: orgC, snapshotSha256: "f".repeat(64), action: "approved", createdAt: "2026-12-18T10:02:00Z" }
  ]);
  assert.equal(summary.totalApprovers, 2);
  assert.equal(summary.approvedApprovers, 1);
  assert.equal(summary.pendingApprovers, 1);
  assert.equal(summary.unanimous, false);
});

test("requires unanimous approval and honors the latest revocation or rejection", () => {
  const item = amendment();
  const events = [
    { id: "1", organizationId: orgA, snapshotSha256: item.snapshotSha256, action: "approved", createdAt: "2026-12-18T10:00:00Z" },
    { id: "2", organizationId: orgC, snapshotSha256: item.snapshotSha256, action: "approved", createdAt: "2026-12-18T10:01:00Z" }
  ];
  assert.equal(summarizeSourceSetAmendmentApprovals(item, events).unanimous, true);
  events.push({ id: "3", organizationId: orgC, snapshotSha256: item.snapshotSha256, action: "revoked", createdAt: "2026-12-18T10:02:00Z" });
  const revoked = summarizeSourceSetAmendmentApprovals(item, events);
  assert.equal(revoked.unanimous, false);
  assert.equal(revoked.pendingApprovers, 1);
  events.push({ id: "4", organizationId: orgC, snapshotSha256: item.snapshotSha256, action: "rejected", createdAt: "2026-12-18T10:03:00Z" });
  assert.equal(summarizeSourceSetAmendmentApprovals(item, events).blocked, true);
});


test("derives approver organizations from server-loaded need ownership, never caller-supplied organization IDs", () => {
  const item = amendment({ sourceOrganizationIds: [orgB] });
  assert.deepEqual(item.requiredApproverOrganizationIds, [orgA, orgC]);
  const current = {
    conceptId: "323e4567-e89b-42d3-a456-426614174001", version: 3,
    snapshotSha256: baseHash, title: "Community water resilience",
    concept: { outcome: "Reliable water access" },
    sourceNeedIds: [needA, needB],
    persistedSourceNeedOrganizations: [
      { needId: needA, organizationId: orgA },
      { needId: needB, organizationId: orgB }
    ]
  };
  assert.throws(() => createSourceSetAmendmentSnapshot({
    expectedVersion: 3, baseSnapshotSha256: baseHash,
    sourceNeedIds: [needA, needC], sourceOrganizationIds: [orgA, orgC],
    persistedSourceNeedOrganizations: [{ needId: needA, organizationId: orgA }],
    reason: "Add a newly verified source need and its originating organization."
  }, current), /ownership must exactly cover/);
});

test("rejects malformed approval events and approver sets", () => {
  const item = amendment();
  assert.throws(() => summarizeSourceSetAmendmentApprovals({ ...item, requiredApproverOrganizationIds: [] }, []), /invalid/);
  assert.throws(() => summarizeSourceSetAmendmentApprovals({ ...item, requiredApproverOrganizationIds: [orgA, orgA] }, []), /unique/);
});
