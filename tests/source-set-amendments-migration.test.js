import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../db/migrations/031_governed_source_set_amendment_ledger.sql", import.meta.url), "utf8");
const createFunction = await readFile(new URL("../db/migrations/032_create_source_set_amendment.sql", import.meta.url), "utf8");
const decisionFunction = await readFile(new URL("../db/migrations/033_record_source_set_amendment_decisions.sql", import.meta.url), "utf8");

test("source-set amendment proposals bind the exact immutable base revision and proposed membership", () => {
  assert.match(migration, /CREATE TABLE funding_program_concept_source_amendments/);
  assert.match(migration, /FOREIGN KEY \(candidate_owner_organization_id, concept_id, base_version, base_snapshot_sha256\)/);
  assert.match(migration, /proposed_source_need_ids uuid\[\] NOT NULL CHECK \(cardinality\(proposed_source_need_ids\) BETWEEN 2 AND 30\)/);
  assert.match(migration, /proposed_source_organization_ids uuid\[\] NOT NULL CHECK \(cardinality\(proposed_source_organization_ids\) BETWEEN 1 AND 30\)/);
  assert.match(migration, /revision_snapshot_sha256 text NOT NULL CHECK/);
  assert.match(migration, /WHERE status = 'pending'/);
});

test("amendment decision events are append-only and bound to the exact proposal hash", () => {
  assert.match(migration, /CREATE TABLE funding_program_concept_source_amendment_events/);
  assert.match(migration, /FOREIGN KEY \(amendment_id, snapshot_sha256\)/);
  assert.match(migration, /action text NOT NULL CHECK \(action IN \('approved','rejected','revoked'\)\)/);
  assert.match(migration, /CREATE TRIGGER funding_program_concept_source_amendment_events_immutable/);
  assert.match(migration, /funding_program_concept_source_amendment_events_are_append_only/);
});

test("proposal snapshots cannot be rewritten and status only moves out of pending", () => {
  assert.match(migration, /CREATE TRIGGER funding_program_concept_source_amendment_immutable/);
  assert.match(migration, /OLD\.status = ''pending'' AND NEW\.status IN \(''approved'',''rejected'',''superseded''\)/);
  assert.match(migration, /funding_program_concept_source_amendment_is_immutable/);
});

test("amendment rows are tenant-isolated and only authorized originator admins can read party data", () => {
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /funding_program_concept_source_amendments_party_read/);
  assert.match(migration, /funding_program_concept_source_amendment_events_party_read/);
  assert.match(migration, /m\.role IN \('owner','admin'\)/);
  assert.match(migration, /GRANT INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor/);
  assert.doesNotMatch(migration, /BYPASSRLS/);
});


test("proposal creation derives originators from persisted needs and revalidates evidence and consent", () => {
  assert.match(createFunction, /CREATE FUNCTION create_funding_program_concept_source_amendment/);
  assert.match(createFunction, /array_agg\(DISTINCT n\.organization_id ORDER BY n\.organization_id\)/);
  assert.match(createFunction, /n\.status = ''submitted''/);
  assert.match(createFunction, /e\.review_status = ''verified''/);
  assert.match(createFunction, /need_sharing_consent_current/);
  assert.match(createFunction, /need_consortium_invitation_current/);
  assert.match(createFunction, /candidate_source_amendment_stale_base_version/);
  assert.match(createFunction, /candidate_source_amendment_base_snapshot_mismatch/);
  assert.match(createFunction, /candidate_source_amendment_idempotency_key_reused/);
  assert.match(createFunction, /status = ''superseded''/);
  assert.match(createFunction, /expected_source_organization_ids uuid/);
  assert.match(createFunction, /derived_originator_ids IS DISTINCT FROM expected_source_organization_ids/);
  assert.doesNotMatch(createFunction, /target_source_organization_ids/);
});

test("unanimous decisions atomically create a new immutable revision and replace originators", () => {
  assert.match(decisionFunction, /CREATE FUNCTION record_funding_program_concept_source_amendment_decision/);
  assert.match(decisionFunction, /candidate_source_amendment_originator_admin_required/);
  assert.match(decisionFunction, /UPDATE funding_program_concept_source_amendments[\s\S]*SET status = ''superseded''/);
  assert.match(decisionFunction, /all_approvers_approved/);
  assert.match(decisionFunction, /required_count := cardinality\(amendment\.proposed_source_organization_ids\)/);
  assert.match(decisionFunction, /approved_count = required_count/);
  assert.match(decisionFunction, /INSERT INTO funding_program_concept_revisions/);
  assert.match(decisionFunction, /source_need_ids = amendment\.proposed_source_need_ids/);
  assert.match(decisionFunction, /lifecycle_state = ''awaiting_consent''/);
  assert.match(decisionFunction, /DELETE FROM funding_program_concept_originators/);
  assert.match(decisionFunction, /INSERT INTO funding_program_concept_originators/);
  assert.match(decisionFunction, /status = ''approved''/);
  assert.match(decisionFunction, /status = ''superseded''/);
  assert.match(decisionFunction, /derived_originator_ids IS DISTINCT FROM amendment/);
});


test("context lookup reveals persisted ownership only after current source access checks", () => {
  assert.match(createFunction, /CREATE FUNCTION get_funding_program_concept_source_amendment_context/);
  assert.match(createFunction, /candidate_source_amendment_requires_submitted_verified_needs/);
  assert.match(createFunction, /candidate_source_amendment_consent_or_invitation_required/);
  assert.match(createFunction, /jsonb_agg\(jsonb_build_object/);
  assert.match(createFunction, /source_need_organizations jsonb/);
});


test("candidate source amendment routes are tenant protected and documented with idempotency", async () => {
  const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
  const openapiRoot = await readFile(new URL("../openapi.yaml", import.meta.url), "utf8");
const openapiFragments = await Promise.all(Array.from({ length: 5 }, (_, index) =>
  readFile(new URL(`../openapi/paths/part-${String(index + 1).padStart(2, "0")}.yaml`, import.meta.url), "utf8")
));
const openapi = openapiRoot + "\\n" + openapiFragments.join("\\n");
  assert.match(server, /source-amendments/);
  assert.match(server, /createFundingProgramConceptSourceAmendment/);
  assert.match(server, /recordFundingProgramConceptSourceAmendmentDecision/);
  assert.match(openapi, /\/api\/opportunity-candidates\/\{candidateId\}\/source-amendments:/);
  assert.match(openapi, /\/api\/opportunity-candidates\/\{candidateId\}\/source-amendments\/\{amendmentId\}\/approvals:/);
  assert.match(openapi, /Idempotency-Key/);
});
