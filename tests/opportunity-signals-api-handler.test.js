import test from "node:test";
import assert from "node:assert/strict";
import { handleOpportunitySignals } from "../src/api/domains/opportunities/handlers.js";

function response() { return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(value) { this.body = JSON.parse(value); } }; }
function context(overrides = {}) { return { req: { method: "GET" }, res: response(), url: new URL("http://localhost/api/opportunities/need-1/signals"), requestId: "req-1", postgresStore: { pool: {} }, async listOpportunitySignals(_pool, id) { return { data: [{ id }] }; }, ...overrides }; }

test("opportunity signals handler preserves response envelope and delegates storage lookup", async () => {
  const c = context();
  assert.equal(await handleOpportunitySignals(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: [{ id: "need-1" }], requestId: "req-1" });
});

test("opportunity signals handler preserves unavailable-storage response", async () => {
  const c = context({ postgresStore: null });
  assert.equal(await handleOpportunitySignals(c), true);
  assert.equal(c.res.statusCode, 503);
  assert.equal(c.res.body.error, "signal_storage_not_configured");
});

test("opportunity signals handler ignores unrelated routes and methods", async () => {
  assert.equal(await handleOpportunitySignals(context({ url: new URL("http://localhost/api/opportunities/need-1") })), false);
  assert.equal(await handleOpportunitySignals(context({ req: { method: "POST" } })), false);
});

test("opportunity signals handler decodes the opportunity identifier before lookup", async () => {
  let received;
  const c = context({ url: new URL("http://localhost/api/opportunities/need%2Fwith%20space/signals"), async listOpportunitySignals(_pool, id) { received = id; return { data: [] }; } });
  assert.equal(await handleOpportunitySignals(c), true);
  assert.equal(received, "need/with space");
});
