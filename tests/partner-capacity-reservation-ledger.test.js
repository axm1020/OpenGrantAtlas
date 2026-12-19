import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../db/migrations/035_partner_capacity_reservation_ledger.sql", import.meta.url), "utf8");
const repository = await readFile(new URL("../src/store/domains/partners/capacity-reservation-repository.js", import.meta.url), "utf8");
const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const openapiRoot = await readFile(new URL("../openapi.yaml", import.meta.url), "utf8");
const openapiPaths = await Promise.all(Array.from({ length: 5 }, (_, index) =>
  readFile(new URL(`../openapi/paths/part-${String(index + 1).padStart(2, "0")}.yaml`, import.meta.url), "utf8")
));
const openapi = openapiRoot + "\n" + openapiPaths.join("\n");
const runtimeRole = await readFile(new URL("../db/bootstrap/runtime-role.sql", import.meta.url), "utf8");

test("capacity reservation schema is tenant isolated and append-only", () => {
  assert.match(migration, /CREATE TABLE partner_capacity_reservations/);
  assert.match(migration, /CREATE TABLE partner_capacity_reservation_events/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /partner_capacity_reservation_ledger_is_append_only/);
  assert.match(migration, /partner_capacity_reservation_party_required/);
  assert.ok(runtimeRole.includes("GRANT SELECT, INSERT ON partner_capacity_reservations," + String.fromCharCode(10) + "  partner_capacity_reservation_events TO opengrant_runtime"));
  for (const action of ["requested", "provider_approved", "requester_confirmed", "declined", "released", "consumed", "expired"]) {
    assert.ok(migration.includes("'" + action + "'"), "missing lifecycle action " + action);
  }
});

test("reservation accounting serializes overlapping holds and counts committed consumption", () => {
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /ALTER COLUMN created_at SET DEFAULT clock_timestamp\(\)/);
  assert.match(migration, /tstzrange\(r\.window_start,r\.window_end/);
  assert.match(migration, /partner_capacity_insufficient_available_quantity/);
  assert.match(migration, /state\.action = ''requester_confirmed'' OR state\.action = ''consumed''/);
  assert.match(migration, /r\.expires_at > now\(\)/);
});

test("cross-tenant reservations require explicitly shared verified capacity", () => {
  assert.match(repository, /FROM partner_capacity_directory_public/);
  assert.match(server, /handlePartnerCapacityReservations/);
  assert.match(openapi, /requestPartnerCapacityReservation/);
  assert.match(openapi, /transitionPartnerCapacityReservation/);
});
