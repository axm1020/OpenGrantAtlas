import test from "node:test";
import assert from "node:assert/strict";
import { PostgresStore, createPostgresPool, verifyAuditEvents } from "../src/postgres-store.js";

function fakePool({ role = "editor", failOperation = false } = {}) {
  const calls = [];
  const auditEvents = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT role FROM organization_memberships")) {
        return { rows: role ? [{ role }] : [] };
      }
      if (sql.startsWith("INSERT INTO projects")) {
        if (failOperation) throw new Error("simulated_write_failure");
        return { rows: [{ id: "project-1", name: values[2] }] };
      }
      if (sql.startsWith("INSERT INTO match_runs")) {
        return { rows: [{ id: "run-1", algorithm_version: values[2], input_fingerprint: values[3], catalogue_fingerprint: values[4] }] };
      }
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
      if (sql.startsWith("SELECT sequence_no, event_hash FROM audit_events")) {
        const previous = auditEvents.at(-1);
        return { rows: previous ? [{ sequence_no: previous.sequence_no, event_hash: previous.event_hash }] : [] };
      }
      if (sql.startsWith("INSERT INTO audit_events")) {
        const event = {
          id: `audit-${auditEvents.length + 1}`,
          sequence_no: values[1],
          action: values[3],
          request_id: values[6],
          previous_hash: values[8],
          event_hash: values[9]
        };
        auditEvents.push(event);
        return { rows: [event] };
      }
      if (sql === "COMMIT" || sql === "ROLLBACK" || sql === "BEGIN") return { rows: [] };
      if (sql.startsWith("SELECT set_config")) return { rows: [] };
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return {
    calls,
    async connect() { return client; },
    async query(sql, values) { calls.push({ sql, values }); return { rows: [] }; },
    async end() {}
  };
}

const org = "123e4567-e89b-42d3-a456-426614174000";

test("requires explicit database configuration and bounds pool size", () => {
  assert.throws(() => createPostgresPool({}), /DATABASE_URL/);
  assert.throws(() => createPostgresPool({ DATABASE_URL: "postgres://localhost/test", PG_POOL_MAX: "0" }), /PG_POOL_MAX/);
  assert.throws(() => createPostgresPool({ DATABASE_URL: "postgres://localhost/test", PG_POOL_MAX: "many" }), /PG_POOL_MAX/);
});

test("rejects unverified or malformed tenant context before acquiring a connection", async () => {
  const pool = fakePool();
  const store = new PostgresStore(pool);
  await assert.rejects(() => store.listProjects("", org), /verified principal/);
  await assert.rejects(() => store.listProjects("principal-1", "not-a-uuid"), /UUID/);
  await assert.rejects(() => store.getProject("principal-1", org, "not-a-project-id"), /project UUID/);
  assert.equal(pool.calls.length, 0);
});

test("sets tenant identity transaction-locally and commits authorized writes", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  const created = await store.createProject("principal-1", org, { name: "Privacy Engine" });
  assert.equal(created.id, "project-1");
  assert.ok(pool.calls.some(call => call.sql === "BEGIN"));
  assert.ok(pool.calls.some(call => call.sql.startsWith("SELECT set_config") &&
    call.values[0] === "principal-1" && call.values[1] === org));
  assert.ok(pool.calls.some(call => call.sql === "COMMIT"));
  const auditInsert = pool.calls.find(call => call.sql.startsWith("INSERT INTO audit_events"));
  assert.ok(auditInsert);
  assert.equal(auditInsert.values[3], "project.created");
  assert.equal(auditInsert.values[6], null);
  assert.match(auditInsert.values[9], /^[a-f0-9]{64}$/);
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("denies viewer writes and rolls back before releasing the connection", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  await assert.rejects(
    () => store.createProject("principal-1", org, { name: "Blocked" }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO projects")), false);
});

test("rolls back failed operations and always releases the client", async () => {
  const pool = fakePool({ role: "editor", failOperation: true });
  const store = new PostgresStore(pool);
  await assert.rejects(() => store.createProject("principal-1", org, { name: "Failure" }), /simulated_write_failure/);
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("records match runs through the write capability, not viewer read access", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  await assert.rejects(
    () => store.recordMatchRun("principal-1", org, "123e4567-e89b-42d3-a456-426614174002", {
      algorithmVersion: "v1",
      inputFingerprint: "a".repeat(64),
      results: []
    }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO match_runs")), false);
});

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("need sharing consent migration is tenant-scoped, append-only, and owner/admin controlled", async () => {
  const sql = await readFile(resolve("db/migrations/015_need_sharing_consent_governance.sql"), "utf8");
  assert.match(sql, /CREATE TABLE need_sharing_consent_events/);
  assert.match(sql, /UNIQUE \(organization_id, idempotency_key\)/);
  assert.match(sql, /REFERENCES unfunded_needs\(organization_id, id\) ON DELETE RESTRICT/);
  assert.match(sql, /CREATE TRIGGER need_sharing_consent_events_immutable/);
  assert.match(sql, /need_sharing_consent_events_are_append_only/);
  assert.match(sql, /ALTER TABLE need_sharing_consent_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /unfunded_needs_private_until_consent CHECK \(sharing_scope = 'private'\)/);
  assert.match(sql, /m\.role IN \('owner', 'admin'\)/);
  assert.match(sql, /need_sharing_consent_member_read[\s\S]*m\.role IN \('owner', 'admin'\)/);
  assert.match(sql, /sharing_scope = 'consortium'[\s\S]*cardinality\(audience_organization_ids\) BETWEEN 1 AND 50/);
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT SELECT, INSERT ON need_sharing_consent_events TO opengrant_runtime/);
  assert.doesNotMatch(grants, /budget_basis, sharing_scope, status/);
  assert.doesNotMatch(grants, /UPDATE[^;]*need_sharing_consent_events/);
});

test("consortium invitation migration binds acceptance to current tenant consent and append-only events", async () => {
  const sql = await readFile(resolve("db/migrations/016_need_consortium_invitations.sql"), "utf8");
  assert.match(sql, /CREATE TABLE need_consortium_invitation_events/);
  assert.match(sql, /CREATE TABLE need_consortium_consent_current/);
  assert.match(sql, /CREATE UNIQUE INDEX need_consortium_invitation_single_invite_idx/);
  assert.match(sql, /CREATE TRIGGER need_sharing_consent_projection_refresh/);
  assert.match(sql, /ALTER TABLE need_consortium_consent_current ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE TRIGGER need_consortium_invitation_events_immutable/);
  assert.match(sql, /need_consortium_invitation_events_are_append_only/);
  assert.match(sql, /ALTER TABLE need_consortium_invitation_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp/);
  assert.match(sql, /REVOKE ALL ON FUNCTION is_current_consortium_consent\(uuid, uuid, uuid\) FROM PUBLIC/);
  assert.match(sql, /REVOKE ALL ON FUNCTION is_current_consortium_consent_for_source\(uuid, uuid, uuid, uuid\) FROM PUBLIC/);
  assert.match(sql, /app\.organization_id/);
  assert.match(sql, /ANY\(c\.audience_organization_ids\)/);
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT SELECT, INSERT ON need_consortium_invitation_events TO opengrant_runtime/);
  assert.match(grants, /GRANT EXECUTE ON FUNCTION is_current_consortium_consent_for_source\(uuid, uuid, uuid, uuid\) TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT SELECT ON need_consortium_consent_current/);
  assert.match(grants, /GRANT EXECUTE ON FUNCTION is_current_consortium_consent\(uuid, uuid, uuid\) TO opengrant_runtime/);
  assert.doesNotMatch(grants, /UPDATE[^;]*need_consortium_invitation_events/);
});

test("shared-needs access requires active consent, verified evidence, and accepted consortium invitation", async () => {
  const sql = await readFile(resolve("db/migrations/017_consent_aware_shared_need_access.sql"), "utf8");
  assert.match(sql, /ALTER TABLE need_consortium_consent_current RENAME TO need_sharing_consent_current/);
  assert.match(sql, /CREATE TABLE need_consortium_invitation_current/);
  assert.match(sql, /CREATE FUNCTION can_access_shared_need\(source_org uuid, target_need uuid\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION can_access_shared_need\(uuid, uuid\) FROM PUBLIC/);
  assert.match(sql, /CREATE POLICY unfunded_needs_shared_recipient_read/);
  assert.match(sql, /CREATE POLICY need_evidence_shared_recipient_read/);
  assert.match(sql, /review_status = 'verified'/);
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT EXECUTE ON FUNCTION can_access_shared_need\(uuid, uuid\) TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT SELECT ON need_sharing_consent_current/);
  assert.doesNotMatch(grants, /GRANT SELECT ON need_consortium_invitation_current/);
  const reviewerGrants = await readFile(resolve("db/bootstrap/reviewer-role.sql"), "utf8");
  assert.match(reviewerGrants, /GRANT EXECUTE ON FUNCTION can_access_shared_need\(uuid, uuid\) TO opengrant_reviewer/);
});

test("public network insights suppress cohorts below five and return only coarse aggregate bands", async () => {
  const sql = await readFile(resolve("db/migrations/018_public_network_insights.sql"), "utf8");
  assert.match(sql, /CREATE FUNCTION is_public_shared_need\(source_org uuid, target_need uuid\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION is_public_shared_need\(uuid, uuid\) FROM PUBLIC/);
  const store = await readFile(resolve("src/postgres-store.js"), "utf8");
  assert.match(store, /HAVING count\(\*\) >= 5/);
  assert.match(store, /organization_cohort_band/);
  assert.match(store, /beneficiary_scale_band/);
  assert.match(store, /urgency_band/);
  assert.match(store, /LIMIT 100/);
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT EXECUTE ON FUNCTION is_public_shared_need\(uuid, uuid\) TO opengrant_runtime/);
});

test("funding signal candidates are curator-governed and only current verified projections are public", async () => {
  const sql = await readFile(resolve("db/migrations/019_opportunity_signal_review.sql"), "utf8");
  assert.match(sql, /CREATE TABLE opportunity_signal_candidates/);
  assert.match(sql, /CREATE TABLE opportunity_signal_review_events/);
  assert.match(sql, /CREATE TABLE opportunity_signals/);
  assert.match(sql, /opportunity_signal_review_events_are_append_only/);
  assert.match(sql, /opportunity_signal_candidate_review_is_immutable/);
  assert.match(sql, /opportunity_signals_one_current_field_idx/);
  assert.match(sql, /opportunity_signals_verified_public_read/);
  assert.ok(sql.includes("request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$')"));
  assert.ok(sql.includes("source_url text NOT NULL CHECK (source_url ~ '^https://')"));
  assert.ok(sql.includes("FOREIGN KEY (opportunity_id, candidate_id, source_snapshot_id)"));
  assert.match(sql, /opportunity_signal_candidate_snapshot_guard/);
  assert.match(sql, /opportunity_signal_verified_insert_guard/);
  const maintenance = await readFile(resolve("db/bootstrap/maintenance-role.sql"), "utf8");
  assert.match(maintenance, /GRANT INSERT ON opportunity_signal_candidates TO opengrant_maintenance/);
  const reviewer = await readFile(resolve("db/bootstrap/reviewer-role.sql"), "utf8");
  assert.match(reviewer, /GRANT SELECT, INSERT ON opportunity_signal_review_events TO opengrant_reviewer/);
  const runtime = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(runtime, /GRANT SELECT ON opportunity_signals TO opengrant_runtime/);
  assert.doesNotMatch(runtime, /GRANT SELECT ON opportunity_signal_candidates/);
});

test("database migration enforces tenant membership in row policies", async () => {
  const sql = await readFile(resolve("db/migrations/002_tenant_policy_hardening.sql"), "utf8");
  assert.match(sql, /projects_member_read[\s\S]*membership\.principal_id = current_setting\('app\.principal_id', true\)/);
  assert.match(sql, /projects_member_insert[\s\S]*membership\.role IN \('owner', 'admin', 'editor'\)/);
  assert.match(sql, /projects_admin_delete[\s\S]*membership\.role IN \('owner', 'admin'\)/);
  assert.match(sql, /match_runs_member_insert[\s\S]*created_by = current_setting\('app\.principal_id', true\)/);
});

test("persists immutable match history with both project and catalogue fingerprints", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  const run = await store.recordMatchRun("principal-1", org, "123e4567-e89b-42d3-a456-426614174001", {
    algorithmVersion: "matching-v1",
    inputFingerprint: "a".repeat(64),
    catalogueFingerprint: "b".repeat(64),
    results: [{ opportunity: { id: "grant-1" }, match: { score: 82 } }]
  });
  assert.equal(run.id, "run-1");
  const insert = pool.calls.find(call => call.sql.startsWith("INSERT INTO match_runs"));
  assert.equal(insert.values[3], "a".repeat(64));
  assert.equal(insert.values[4], "b".repeat(64));
});

test("migration runner records a migration only inside its transaction", async () => {
  const source = await readFile(resolve("src/migrate.js"), "utf8");
  assert.match(source, /await client\.query\("BEGIN"\)[\s\S]*await client\.query\(sql\)[\s\S]*INSERT INTO schema_migrations[\s\S]*await client\.query\("COMMIT"\)/);
  assert.match(source, /await client\.query\("ROLLBACK"\)/);
});

test("individual SQL migrations do not nest transactions inside the runner", async () => {
  for (const name of [
    "001_initial_schema.sql",
    "002_tenant_policy_hardening.sql",
    "003_match_catalogue_fingerprint.sql",
    "004_append_only_audit_events.sql",
    "005_audit_chain_guard.sql",
    "006_catalogue_provenance_fields.sql",
    "007_immutable_opportunity_snapshots.sql",
    "008_source_health_monitor.sql"
  ]) {
    const source = await readFile(resolve("db/migrations", name), "utf8");
    assert.doesNotMatch(source, /^\s*(BEGIN|COMMIT);\s*$/m);
  }
});

test("hash-chains consecutive audit events and binds request identifiers", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  await store.createProject("principal-1", org, { name: "One" }, "req-1");
  await store.createProject("principal-1", org, { name: "Two" }, "req-2");
  const events = pool.calls.filter(call => call.sql.startsWith("INSERT INTO audit_events"));
  assert.equal(events.length, 2);
  assert.equal(events[0].values[1], "1");
  assert.equal(events[1].values[1], "2");
  assert.equal(events[1].values[8], events[0].values[9]);
  assert.equal(events[1].values[6], "req-2");
});

test("audit migration makes the timeline tenant-scoped and immutable", async () => {
  const sql = await readFile(resolve("db/migrations/004_append_only_audit_events.sql"), "utf8");
  assert.match(sql, /ALTER TABLE audit_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE POLICY audit_member_read/);
  assert.match(sql, /CREATE POLICY audit_editor_insert/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON audit_events/);
  const chainGuard = await readFile(resolve("db/migrations/005_audit_chain_guard.sql"), "utf8");
  assert.match(chainGuard, /audit_event_sequence_mismatch/);
  assert.match(chainGuard, /audit_event_previous_hash_mismatch/);
  assert.match(chainGuard, /BEFORE INSERT ON audit_events/);
  const bootstrap = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(bootstrap, /GRANT SELECT, INSERT ON audit_events TO opengrant_runtime/);
});

test("audit timeline pagination is bounded and remains tenant-scoped", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  const rows = await store.listAuditEvents("principal-1", org, { limit: 1000, offset: 2_000_000 });
  assert.deepEqual(rows, []);
  const query = pool.calls.find(call => call.sql.includes("FROM audit_events") && call.sql.includes("LIMIT $2 OFFSET $3"));
  assert.deepEqual(query.values, [org, 100, 1_000_000]);
});


test("audit verifier detects sequence gaps and broken previous-hash links", () => {
  const sequenceGap = verifyAuditEvents([{
    sequence_no: "2",
    previous_hash: null,
    event_hash: "0".repeat(64)
  }], 2);
  assert.equal(sequenceGap.valid, false);
  assert.equal(sequenceGap.reason, "sequence_gap");
  assert.equal(sequenceGap.firstInvalidSequence, "2");

  const brokenLink = verifyAuditEvents([{
    sequence_no: "1",
    previous_hash: "f".repeat(64),
    event_hash: "0".repeat(64)
  }], 1);
  assert.equal(brokenLink.valid, false);
  assert.equal(brokenLink.reason, "previous_hash_mismatch");
});

test("audit verifier distinguishes a valid checked prefix from a complete chain", () => {
  const result = verifyAuditEvents([], 4);
  assert.equal(result.valid, true);
  assert.equal(result.complete, false);
  assert.equal(result.checked, 0);
  assert.equal(result.total, 4);
});
/);
  assert.match(sql, /source_url text NOT NULL CHECK \(source_url ~ '\^https:\/\/'\)/);
  assert.match(sql, /FOREIGN KEY \(opportunity_id, candidate_id, source_snapshot_id\)/);
  assert.match(sql, /opportunity_signal_candidate_snapshot_guard/);
  assert.match(sql, /opportunity_signal_verified_insert_guard/);
  const maintenance = await readFile(resolve("db/bootstrap/maintenance-role.sql"), "utf8");
  assert.match(maintenance, /GRANT INSERT ON opportunity_signal_candidates TO opengrant_maintenance/);
  const reviewer = await readFile(resolve("db/bootstrap/reviewer-role.sql"), "utf8");
  assert.match(reviewer, /GRANT SELECT, INSERT ON opportunity_signal_review_events TO opengrant_reviewer/);
  const runtime = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(runtime, /GRANT SELECT ON opportunity_signals TO opengrant_runtime/);
  assert.doesNotMatch(runtime, /GRANT SELECT ON opportunity_signal_candidates/);
});

test("database migration enforces tenant membership in row policies", async () => {
  const sql = await readFile(resolve("db/migrations/002_tenant_policy_hardening.sql"), "utf8");
  assert.match(sql, /projects_member_read[\s\S]*membership\.principal_id = current_setting\('app\.principal_id', true\)/);
  assert.match(sql, /projects_member_insert[\s\S]*membership\.role IN \('owner', 'admin', 'editor'\)/);
  assert.match(sql, /projects_admin_delete[\s\S]*membership\.role IN \('owner', 'admin'\)/);
  assert.match(sql, /match_runs_member_insert[\s\S]*created_by = current_setting\('app\.principal_id', true\)/);
});

test("persists immutable match history with both project and catalogue fingerprints", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  const run = await store.recordMatchRun("principal-1", org, "123e4567-e89b-42d3-a456-426614174001", {
    algorithmVersion: "matching-v1",
    inputFingerprint: "a".repeat(64),
    catalogueFingerprint: "b".repeat(64),
    results: [{ opportunity: { id: "grant-1" }, match: { score: 82 } }]
  });
  assert.equal(run.id, "run-1");
  const insert = pool.calls.find(call => call.sql.startsWith("INSERT INTO match_runs"));
  assert.equal(insert.values[3], "a".repeat(64));
  assert.equal(insert.values[4], "b".repeat(64));
});

test("migration runner records a migration only inside its transaction", async () => {
  const source = await readFile(resolve("src/migrate.js"), "utf8");
  assert.match(source, /await client\.query\("BEGIN"\)[\s\S]*await client\.query\(sql\)[\s\S]*INSERT INTO schema_migrations[\s\S]*await client\.query\("COMMIT"\)/);
  assert.match(source, /await client\.query\("ROLLBACK"\)/);
});

test("individual SQL migrations do not nest transactions inside the runner", async () => {
  for (const name of [
    "001_initial_schema.sql",
    "002_tenant_policy_hardening.sql",
    "003_match_catalogue_fingerprint.sql",
    "004_append_only_audit_events.sql",
    "005_audit_chain_guard.sql",
    "006_catalogue_provenance_fields.sql",
    "007_immutable_opportunity_snapshots.sql",
    "008_source_health_monitor.sql"
  ]) {
    const source = await readFile(resolve("db/migrations", name), "utf8");
    assert.doesNotMatch(source, /^\s*(BEGIN|COMMIT);\s*$/m);
  }
});

test("hash-chains consecutive audit events and binds request identifiers", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  await store.createProject("principal-1", org, { name: "One" }, "req-1");
  await store.createProject("principal-1", org, { name: "Two" }, "req-2");
  const events = pool.calls.filter(call => call.sql.startsWith("INSERT INTO audit_events"));
  assert.equal(events.length, 2);
  assert.equal(events[0].values[1], "1");
  assert.equal(events[1].values[1], "2");
  assert.equal(events[1].values[8], events[0].values[9]);
  assert.equal(events[1].values[6], "req-2");
});

test("audit migration makes the timeline tenant-scoped and immutable", async () => {
  const sql = await readFile(resolve("db/migrations/004_append_only_audit_events.sql"), "utf8");
  assert.match(sql, /ALTER TABLE audit_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE POLICY audit_member_read/);
  assert.match(sql, /CREATE POLICY audit_editor_insert/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON audit_events/);
  const chainGuard = await readFile(resolve("db/migrations/005_audit_chain_guard.sql"), "utf8");
  assert.match(chainGuard, /audit_event_sequence_mismatch/);
  assert.match(chainGuard, /audit_event_previous_hash_mismatch/);
  assert.match(chainGuard, /BEFORE INSERT ON audit_events/);
  const bootstrap = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(bootstrap, /GRANT SELECT, INSERT ON audit_events TO opengrant_runtime/);
});

test("audit timeline pagination is bounded and remains tenant-scoped", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  const rows = await store.listAuditEvents("principal-1", org, { limit: 1000, offset: 2_000_000 });
  assert.deepEqual(rows, []);
  const query = pool.calls.find(call => call.sql.includes("FROM audit_events") && call.sql.includes("LIMIT $2 OFFSET $3"));
  assert.deepEqual(query.values, [org, 100, 1_000_000]);
});


test("audit verifier detects sequence gaps and broken previous-hash links", () => {
  const sequenceGap = verifyAuditEvents([{
    sequence_no: "2",
    previous_hash: null,
    event_hash: "0".repeat(64)
  }], 2);
  assert.equal(sequenceGap.valid, false);
  assert.equal(sequenceGap.reason, "sequence_gap");
  assert.equal(sequenceGap.firstInvalidSequence, "2");

  const brokenLink = verifyAuditEvents([{
    sequence_no: "1",
    previous_hash: "f".repeat(64),
    event_hash: "0".repeat(64)
  }], 1);
  assert.equal(brokenLink.valid, false);
  assert.equal(brokenLink.reason, "previous_hash_mismatch");
});

test("audit verifier distinguishes a valid checked prefix from a complete chain", () => {
  const result = verifyAuditEvents([], 4);
  assert.equal(result.valid, true);
  assert.equal(result.complete, false);
  assert.equal(result.checked, 0);
  assert.equal(result.total, 4);
});
