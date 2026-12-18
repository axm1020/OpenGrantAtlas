import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerNetworkAndConflicts } from "../src/api/domains/partners/network-handlers.js";

function response() {
  return { status: 0, headers: null, body: null, writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = JSON.parse(body); } };
}
const principal = { subject: "user-1" };
const base = { requestId: "request-1", principal, organizationId: "org-1", queryInteger: (v, d) => v === null ? d : Number(v), readJson: async () => ({}) };

test("discoverable partners preserve filters, bounds and tenant identity", async () => {
  let args;
  const res = response();
  const handled = await handlePartnerNetworkAndConflicts({ ...base, req: { method: "GET" }, res, url: new URL("http://local/api/partners/discoverable?sector=Health&geography=uk&capability=Research&limit=20"), postgresStore: { async listDiscoverablePartnerProfiles(...values) { args = values; return { data: [] }; } } });
  assert.equal(handled, true);
  assert.deepEqual(args, ["user-1", "org-1", { limit: 20, offset: 0, sector: "Health", geography: "UK", capability: "Research" }]);
  assert.equal(res.status, 200);
  assert.equal(res.body.requestId, "request-1");
});

test("discoverable partner filter length is rejected", async () => {
  const res = response();
  const handled = await handlePartnerNetworkAndConflicts({ ...base, req: { method: "GET" }, res, url: new URL("http://local/api/partners/discoverable?sector=" + "x".repeat(81)), postgresStore: {} });
  assert.equal(handled, true);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "invalid_partner_filter");
});

test("conflict disclosure GET is tenant scoped and paginated", async () => {
  let args;
  const res = response();
  await handlePartnerNetworkAndConflicts({ ...base, req: { method: "GET" }, res, url: new URL("http://local/api/partner-conflicts?counterpartyOrganizationId=org-2&limit=10"), postgresStore: { async listPartnerConflictDisclosures(...values) { args = values; return []; } } });
  assert.deepEqual(args, ["user-1", "org-1", { counterpartyOrganizationId: "org-2", limit: 10, offset: 0 }]);
  assert.equal(res.status, 200);
});

test("conflict disclosure POST validates content type and idempotency", async () => {
  const res = response();
  await handlePartnerNetworkAndConflicts({ ...base, req: { method: "POST", headers: { "content-type": "text/plain" } }, res, url: new URL("http://local/api/partner-conflicts"), postgresStore: {} });
  assert.equal(res.status, 415);
  const invalid = response();
  await handlePartnerNetworkAndConflicts({ ...base, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "bad" } }, res: invalid, url: new URL("http://local/api/partner-conflicts"), postgresStore: {} });
  assert.equal(invalid.status, 400);
});

test("conflict disclosure POST preserves normalization and replay status", async () => {
  const res = response();
  let args;
  const body = { counterpartyOrganizationId: "123e4567-e89b-42d3-a456-426614174000", conflictType: "financial_interest", relationshipDescription: "  A disclosed financial relationship with this counterparty.  ", disposition: "recused" };
  await handlePartnerNetworkAndConflicts({ ...base, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "123e4567-e89b-42d3-a456-426614174001" } }, readJson: async (_req, max) => { assert.equal(max, 8192); return body; }, res, url: new URL("http://local/api/partner-conflicts"), postgresStore: { async createPartnerConflictDisclosure(...values) { args = values; return { replayed: true, id: "disclosure-1" }; } } });
  assert.equal(res.status, 200);
  assert.equal(args[0], "user-1");
  assert.equal(args[1], "org-1");
  assert.equal(args[2].relationshipDescription, "A disclosed financial relationship with this counterparty.");
  assert.equal(args[3], "123e4567-e89b-42d3-a456-426614174001");
});

test("unmatched routes and unsupported methods fall through", async () => {
  const res = response();
  assert.equal(await handlePartnerNetworkAndConflicts({ ...base, req: { method: "GET" }, res, url: new URL("http://local/api/other"), postgresStore: {} }), false);
  assert.equal(await handlePartnerNetworkAndConflicts({ ...base, req: { method: "PATCH" }, res, url: new URL("http://local/api/partner-conflicts"), postgresStore: {} }), false);
});
