import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerCapacity } from "../src/api/domains/partners/capacity-handlers.js";

const organizationId = "123e4567-e89b-42d3-a456-426614174000";
const declarationId = "123e4567-e89b-42d3-a456-426614174001";
const idempotencyKey = "123e4567-e89b-42d3-a456-426614174002";
const requestId = "capacity-request-1";
const principal = { subject: "partner-owner" };
const validDeclaration = {
  capability: "Water infrastructure", sector: "Water", geography: "gb",
  capacityQuantity: 12, capacityUnit: "engineers",
  windowStart: "2027-01-01T00:00:00.000Z", windowEnd: "2027-06-01T00:00:00.000Z",
  shareWithNetwork: true
};

function response() {
  return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(value) { this.body = JSON.parse(value); } };
}
function context({ method = "GET", path = "/api/partner-capacity?limit=20&offset=5&history=true",
  headers = {}, body = validDeclaration, store = {} } = {}) {
  const postgresStore = {
    async listPartnerCapacity(...args) { return { data: [], count: 0, received: args }; },
    async declarePartnerCapacity(...args) { return { id: "capacity-1", replayed: false, received: args }; },
    async withdrawPartnerCapacity(...args) { return { id: declarationId, replayed: false, received: args }; },
    ...store
  };
  return {
    req: { method, headers: { "content-type": "application/json", ...headers } },
    res: response(), url: new URL(path, "http://localhost"), requestId, postgresStore,
    principal, organizationId,
    queryInteger(value, fallback, min, max) { return value == null ? fallback : Math.min(max, Math.max(min, Number(value))); },
    async readJson(_req, limit) { assert.ok(limit === 8192 || limit === 2048); return body; }
  };
}

test("partner capacity list preserves tenant identity, pagination, history and response", async () => {
  const c = context();
  assert.equal(await handlePartnerCapacity(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: [], count: 0, received: ["partner-owner", organizationId,
    { limit: 20, offset: 5, includeHistory: true }], requestId });
});

test("partner capacity declaration normalizes fields and preserves create/replay status", async () => {
  const c = context({ method: "POST", headers: { "idempotency-key": idempotencyKey } });
  assert.equal(await handlePartnerCapacity(c), true);
  assert.equal(c.res.statusCode, 201);
  const received = c.res.body.data.received;
  assert.equal(received[0], "partner-owner");
  assert.equal(received[1], organizationId);
  assert.deepEqual(received[2], { capability: "Water infrastructure", sector: "Water",
    geography: "GB", capacityQuantity: 12, capacityUnit: "engineers",
    windowStart: "2027-01-01T00:00:00.000Z", windowEnd: "2027-06-01T00:00:00.000Z",
    shareWithNetwork: true });
  assert.equal(received[3], idempotencyKey);
  assert.equal(received[4], requestId);
  const replay = context({ method: "POST", headers: { "idempotency-key": idempotencyKey },
    store: { async declarePartnerCapacity() { return { id: "replayed", replayed: true }; } } });
  await handlePartnerCapacity(replay);
  assert.equal(replay.res.statusCode, 200);
});

test("partner capacity declaration validates content type, idempotency and payload", async () => {
  const path = "/api/partner-capacity";
  const missingJson = context({ method: "POST", path, headers: { "content-type": "text/plain" } });
  await handlePartnerCapacity(missingJson);
  assert.equal(missingJson.res.statusCode, 415);
  const missingKey = context({ method: "POST", path });
  await handlePartnerCapacity(missingKey);
  assert.equal(missingKey.res.statusCode, 400);
  const invalidBody = context({ method: "POST", path, headers: { "idempotency-key": idempotencyKey },
    body: { ...validDeclaration, capacityQuantity: 0 } });
  await handlePartnerCapacity(invalidBody);
  assert.equal(invalidBody.res.statusCode, 422);
  assert.equal(invalidBody.res.body.error, "invalid_partner_capacity_declaration");
});

test("partner capacity withdrawal validates and dispatches bounded reason", async () => {
  const path = `/api/partner-capacity/${declarationId}/withdraw`;
  let received;
  const c = context({ method: "POST", path, headers: { "idempotency-key": idempotencyKey },
    body: { reason: "Capacity no longer available" },
    store: { async withdrawPartnerCapacity(...args) { received = args; return { id: declarationId, replayed: false }; } } });
  assert.equal(await handlePartnerCapacity(c), true);
  assert.equal(c.res.statusCode, 201);
  assert.deepEqual(received, ["partner-owner", organizationId, declarationId,
    "Capacity no longer available", idempotencyKey, requestId]);
  const invalid = context({ method: "POST", path, headers: { "idempotency-key": idempotencyKey }, body: { reason: "x" } });
  await handlePartnerCapacity(invalid);
  assert.equal(invalid.res.statusCode, 422);
});

test("partner capacity handler falls through unrelated routes and methods", async () => {
  assert.equal(await handlePartnerCapacity(context({ path: "/api/partner-profile" })), false);
  assert.equal(await handlePartnerCapacity(context({ method: "PATCH", path: "/api/partner-capacity" })), false);
  assert.equal(await handlePartnerCapacity(context({ method: "GET",
    path: `/api/partner-capacity/${declarationId}/withdraw` })), false);
});
