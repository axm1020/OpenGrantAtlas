import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("scheduled IATI ingestion uses durable quota controls and immutable publisher evidence", async () => {
  const sql = await readFile(resolve("db/migrations/027_scheduled_iati_ingestion.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  const ingestionRoles = await readFile(resolve("db/bootstrap/iati-ingestion-roles.sql"), "utf8");
  const tables = [
    "iati_ingestion_sources",
    "iati_ingestion_source_state",
    "iati_ingestion_runs",
    "iati_ingestion_requests",
    "iati_ingestion_request_results",
    "iati_activity_snapshots",
    "iati_funding_transactions"
  ];
  for (const table of tables) {
    assert.match(sql, new RegExp("CREATE TABLE " + table));
    assert.match(sql, new RegExp("ALTER TABLE %I ENABLE ROW LEVEL SECURITY"));
    assert.match(sql, new RegExp("ALTER TABLE %I FORCE ROW LEVEL SECURITY"));
  }
  assert.match(sql, /daily_request_limit integer NOT NULL DEFAULT 500/);
  assert.match(sql, /gateway_key_fingerprint text NOT NULL/);
  assert.match(sql, /iati_ingestion_requests_gateway_quota_idx/);
  assert.match(sql, /CREATE TABLE iati_ingestion_request_results/);
  assert.match(sql, /iati_ingestion_request_results_immutable/);
  assert.match(sql, /min_request_interval_ms integer NOT NULL DEFAULT 1000/);
  assert.match(sql, /page_size integer NOT NULL DEFAULT 250 CHECK \(page_size BETWEEN 1 AND 1000\)/);
  assert.match(sql, /END;\n\$\$;/);
  assert.match(sql, /CREATE ROLE opengrant_ingestion_worker NOLOGIN;/);
  assert.match(sql, /CREATE ROLE opengrant_ingestion_admin NOLOGIN;/);
  assert.match(sql, /GRANT USAGE ON SCHEMA public TO opengrant_ingestion_worker, opengrant_ingestion_admin/);
  assert.match(sql, /GRANT SELECT, INSERT ON iati_ingestion_request_results TO opengrant_ingestion_worker/);
  assert.match(sql, /CREATE POLICY iati_worker_sources_read ON iati_ingestion_sources/);
  assert.match(sql, /CREATE POLICY iati_worker_snapshots_insert ON iati_activity_snapshots/);
  assert.match(sql, /CREATE POLICY iati_admin_sources_access ON iati_ingestion_sources/);
  assert.doesNotMatch(sql, /BYPASSRLS/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin/);
  assert.match(sql, /iati_ingestion_facts_are_immutable/);
  assert.match(sql, /GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker/);
  assert.match(sql, /GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker/);
  assert.match(grants, /GRANT SELECT ON iati_activity_snapshots, iati_funding_transactions TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT (?:INSERT|UPDATE|DELETE)[^;]*iati_(?:activity_snapshots|funding_transactions)/);
  assert.match(ingestionRoles, /GRANT opengrant_ingestion_worker TO :"worker_login"/);
  assert.match(ingestionRoles, /GRANT opengrant_ingestion_admin TO :"admin_login"/);
  assert.doesNotMatch(ingestionRoles, /GRANT opengrant_ingestion_(?:worker|admin) TO opengrant_runtime/);
});
