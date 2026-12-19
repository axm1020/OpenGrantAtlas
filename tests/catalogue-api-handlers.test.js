import test from "node:test";
import assert from "node:assert/strict";
import { handleCatalogueRead } from "../src/api/domains/catalogue/handlers.js";

function response() {
  return { headers: {}, statusCode: null, body: null,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(value) { this.body = JSON.parse(value); } };
}

const base = (overrides = {}) => ({
  req: { method: "GET" }, res: response(),
  url: new URL("http://localhost/api/opportunities"), requestId: "request-1",
  storageDriver: "json", postgresStore: null,
  store: { async list() { return [{ id: "need-1" }]; }, async get(id) { return id === "need-1" ? { id } : null; } },
  queryOpportunities(items, params) { return { data: items, count: items.length, query: params.get("q") || "" }; },
  ...overrides
});

test("catalogue API handler preserves JSON-store list envelope and query", async () => {
  const context = base({ url: new URL("http://localhost/api/opportunities?q=water") });
  assert.equal(await handleCatalogueRead(context), true);
  assert.equal(context.res.statusCode, 200);
  assert.deepEqual(context.res.body, { data: [{ id: "need-1" }], count: 1, query: "water", requestId: "request-1" });
});

test("catalogue API handler forwards bounded PostgreSQL pagination and filters", async () => {
  let received;
  const context = base({ storageDriver: "postgres", postgresStore: { async listOpportunities(options) { received = options; return { data: [], count: 0, limit: options.limit, offset: options.offset }; } }, url: new URL("http://localhost/api/opportunities?limit=500&offset=-3&status=open&sort=deadline_desc") });
  await handleCatalogueRead(context);
  assert.equal(received.limit, 100);
  assert.equal(received.offset, 0);
  assert.equal(received.status, "open");
  assert.equal(received.sort, "deadline_desc");
  assert.equal(context.res.statusCode, 200);
});

test("catalogue API handler returns a record or the established 404 envelope", async () => {
  const found = base({ url: new URL("http://localhost/api/opportunities/need-1") });
  await handleCatalogueRead(found);
  assert.deepEqual(found.res.body, { data: { id: "need-1" }, requestId: "request-1" });
  const missing = base({ url: new URL("http://localhost/api/opportunities/missing") });
  await handleCatalogueRead(missing);
  assert.equal(missing.res.statusCode, 404);
  assert.deepEqual(missing.res.body, { error: "not_found", requestId: "request-1" });
});

test("catalogue API handler ignores unrelated routes", async () => {
  const context = base({ url: new URL("http://localhost/api/needs") });
  assert.equal(await handleCatalogueRead(context), false);
  assert.equal(context.res.statusCode, null);
});

test("catalogue API handler leaves opportunity signal routes to their dedicated handler", async () => {
  const context = base({ url: new URL("http://localhost/api/opportunities/need-1/signals") });
  assert.equal(await handleCatalogueRead(context), false);
  assert.equal(context.res.statusCode, null);
});

test("catalogue API handler keeps opportunity creation maintainer-protected", async () => {
  const context = base({
    req: { method: "POST" },
    url: new URL("http://localhost/api/opportunities")
  });
  assert.equal(await handleCatalogueRead(context), true);
  assert.equal(context.res.statusCode, 403);
  assert.deepEqual(context.res.body, {
    error: "maintainer_authentication_required", requestId: "request-1"
  });
});
