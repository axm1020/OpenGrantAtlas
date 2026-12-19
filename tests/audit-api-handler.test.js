import test from "node:test";
import assert from "node:assert/strict";
import { handleAuditRoutes } from "../src/api/domains/audit/handlers.js";

const requestId = "req-audit-1";
const principal = { subject: "principal-1" };
const organizationId = "123e4567-e89b-42d3-a456-426614174000";

function response() {
  return {
    statusCode: null, body: null,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(value) { this.body = JSON.parse(value); }
  };
}

function context(overrides = {}) {
  return {
    req: { method: "GET" },
    res: response(),
    url: new URL("http://localhost/api/audit"),
    requestId, principal, organizationId,
    postgresStore: {
      async verifyAuditChain(_principalId, _organizationId, options) { return { valid: true, options }; },
      async listAuditEvents(_principalId, _organizationId, options) { return [{ id: "event-1", options }]; }
    },
    queryInteger(value, fallback) { return value == null ? fallback : Number(value); },
    ...overrides
  };
}

test("audit timeline preserves its response envelope and numeric pagination semantics", async () => {
  const c = context({ url: new URL("http://localhost/api/audit?limit=12&offset=4") });
  assert.equal(await handleAuditRoutes(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, {
    data: [{ id: "event-1", options: { limit: 12, offset: 4 } }],
    count: 1, requestId
  });
});

test("audit verification preserves bounded maxEvents parsing and response envelope", async () => {
  const c = context({ url: new URL("http://localhost/api/audit/verify?maxEvents=250") });
  assert.equal(await handleAuditRoutes(c), true);
  assert.deepEqual(c.res.body, {
    data: { valid: true, options: { maxEvents: 250 } }, requestId
  });
});

test("audit handler leaves unrelated routes and methods untouched", async () => {
  assert.equal(await handleAuditRoutes(context({ url: new URL("http://localhost/api/audit/verify"), req: { method: "POST" } })), false);
  assert.equal(await handleAuditRoutes(context({ url: new URL("http://localhost/api/other") })), false);
});
