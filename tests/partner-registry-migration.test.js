import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("partner registry migration enforces tenant isolation and opt-in discovery", async () => {
  const sql = await readFile(resolve("db/migrations/020_partner_registry_and_conflict_disclosures.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_profiles/);
  assert.match(sql, /network_visibility IN \('private', 'discoverable'\)/);
  assert.match(sql, /verification_status IN \('unverified', 'pending_review', 'verified', 'rejected', 'stale'\)/);
  assert.match(sql, /ALTER TABLE partner_profiles FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /partner_profiles_tenant_read/);
  assert.match(sql, /partner_profiles_tenant_or_discoverable_read/);
  assert.match(sql, /network_visibility = 'discoverable' AND verification_status = 'verified'/);
  assert.match(sql, /partner_profiles_admin_insert/);
  assert.match(sql, /partner_profiles_admin_update/);
  assert.match(sql, /jsonb_array_length\(evidence\) <= 50/);
  assert.match(sql, /CREATE INDEX partner_profiles_discovery_idx/);
  assert.match(sql, /partner_profiles_sectors_gin_idx/);
  assert.match(sql, /partner_profiles_geographies_gin_idx/);
  assert.match(sql, /partner_profiles_capabilities_gin_idx/);
});

test("partner conflict disclosures are tenant-private, append-only, and idempotency-keyed", async () => {
  const sql = await readFile(resolve("db/migrations/020_partner_registry_and_conflict_disclosures.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_conflict_disclosure_events/);
  assert.match(sql, /idempotency_key uuid NOT NULL UNIQUE/);
  assert.match(sql, /request_fingerprint text NOT NULL CHECK \(request_fingerprint ~ '\^\[a-f0-9\]\{64\}\$'\)/);
  assert.match(sql, /partner_conflict_disclosure_tenant_read/);
  assert.match(sql, /partner_conflict_disclosure_admin_insert/);
  assert.match(sql, /ALTER TABLE partner_conflict_disclosure_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE TRIGGER partner_conflict_disclosure_events_immutable/);
  assert.match(sql, /partner_conflict_disclosure_events_are_append_only/);
});

test("runtime role receives no mutation privileges on conflict disclosure history", async () => {
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT SELECT, INSERT ON partner_conflict_disclosure_events TO opengrant_runtime/);
  assert.match(grants, /GRANT INSERT/);
  assert.doesNotMatch(grants, /verification_status[^;]*ON partner_profiles/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*partner_conflict_disclosure_events/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*partner_conflict_disclosure_events/);
});
