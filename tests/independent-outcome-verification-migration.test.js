import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../db/migrations/028_independent_outcome_verification.sql", import.meta.url), "utf8");
const evaluatorReadPolicy = await readFile(new URL("../db/migrations/029_independent_evaluator_read_access.sql", import.meta.url), "utf8");
const policyRecursionGuard = await readFile(new URL("../db/migrations/030_independent_evaluator_policy_recursion_guard.sql", import.meta.url), "utf8");

test("independent verification ledger is append-only and binds exact evidence and appointment hashes", () => {
  assert.match(migration, /CREATE TABLE coalition_execution_evaluator_authorization_events/);
  assert.match(migration, /CREATE TABLE coalition_execution_independent_verifications/);
  assert.match(migration, /e\.content_sha256 <> NEW\.evidence_sha256/);
  assert.match(migration, /latest\.appointment_snapshot_sha256 = NEW\.appointment_snapshot_sha256/);
  assert.match(migration, /CREATE TRIGGER coalition_execution_independent_verification_immutable/);
  assert.match(migration, /decision IN \('verified','not_verified','inconclusive'\)/);
});

test("evaluator cannot be a coalition party and needs current dual-party authorization", () => {
  assert.match(migration, /NEW\.evaluator_organization_id IN \(w\.candidate_owner_organization_id,w\.partner_organization_id\)/);
  assert.match(migration, /independent_evaluator_requires_current_dual_party_authorization/);
  assert.match(migration, /CREATE POLICY coalition_evaluator_authorization_party_insert/);
  assert.match(evaluatorReadPolicy, /HAVING count\(DISTINCT latest\.authorizing_organization_id\) = 2/);
  assert.match(evaluatorReadPolicy, /CREATE POLICY coalition_evidence_authorized_evaluator_read/);
  assert.match(evaluatorReadPolicy, /CREATE POLICY coalition_outcome_authorized_evaluator_read/);
  assert.match(policyRecursionGuard, /authorizing_organization_id = nullif\(current_setting/);
  assert.doesNotMatch(policyRecursionGuard, /FROM coalition_execution_workspaces/);
});
