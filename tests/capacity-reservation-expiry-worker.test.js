import test from "node:test";
import assert from "node:assert/strict";
import { expirePartnerCapacityReservations } from "../src/capacity-reservation-expiry-worker.js";

const expired = (id, action = "requested") => ({
  id, expires_at: "2026-01-01T00:00:00.000Z", latest_action: action
});

test("expiry worker appends an idempotent expiry transition for overdue pending reservations", async () => {
  const calls = [];
  const store = {
    async listPartnerCapacityReservations() { return { data: [expired("00000000-0000-4000-8000-000000000001")] }; },
    async transitionPartnerCapacityReservation(...args) { calls.push(args); return {}; }
  };
  const result = await expirePartnerCapacityReservations({
    store, principalId: "worker-subject", organizationId: "00000000-0000-4000-8000-000000000002",
    now: () => Date.parse("2026-01-02T00:00:00.000Z"),
    requestIdFactory: () => "00000000-0000-4000-8000-000000000003"
  });
  assert.deepEqual(result, { scanned: 1, expired: 1, skipped: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][3], "expired");
  assert.match(calls[0][6], /^[0-9a-f-]{36}$/);
});

test("expiry worker ignores live, confirmed, consumed, and terminal reservations", async () => {
  const calls = [];
  const store = {
    async listPartnerCapacityReservations() {
      return { data: [
        { ...expired("00000000-0000-4000-8000-000000000001"), expires_at: "2027-01-01T00:00:00.000Z" },
        expired("00000000-0000-4000-8000-000000000002", "requester_confirmed"),
        expired("00000000-0000-4000-8000-000000000003", "declined")
      ] };
    },
    async transitionPartnerCapacityReservation(...args) { calls.push(args); }
  };
  const result = await expirePartnerCapacityReservations({
    store, principalId: "worker-subject", organizationId: "00000000-0000-4000-8000-000000000004",
    now: () => Date.parse("2026-01-02T00:00:00.000Z")
  });
  assert.deepEqual(result, { scanned: 3, expired: 0, skipped: 3 });
  assert.equal(calls.length, 0);
});

test("expiry worker rejects missing tenant identity rather than bypassing tenant scope", async () => {
  const store = { listPartnerCapacityReservations() {}, transitionPartnerCapacityReservation() {} };
  await assert.rejects(() => expirePartnerCapacityReservations({ store, organizationId: "org" }), /worker principal/i);
});
