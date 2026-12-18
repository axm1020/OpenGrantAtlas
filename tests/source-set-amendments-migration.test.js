import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../db/migrations/031_governed_source_set_amendment_ledger.sql", import.meta.url), "utf8");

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
  assert.match(migration, /OLD\.status = 'pending' AND NEW\.status IN \('approved','rejected','superseded'\)/);
  assert.match(migration, /funding_program_concept_source_amendment_is_immutable/);
});

test("amendment rows are tenant-isolated and only authorized originator admins can read party data", () => {
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /funding_program_concept_source_amendments_party_read/);
  assert.match(migration, /funding_program_concept_source_amendment_events_party_read/);
  assert.match(migration, /m\.role IN \('owner','admin'\)/);
  assert.match(migration, /GRANT DELETE ON funding_program_concept_originators TO opengrant_concept_governor/);
  assert.doesNotMatch(migration, /BYPASSRLS/);
});
