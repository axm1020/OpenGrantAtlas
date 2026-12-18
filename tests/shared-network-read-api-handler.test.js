import test from "node:test";
import assert from "node:assert/strict";
import { handleSharedNetworkReads } from "../src/api/domains/needs/network-read-handlers.js";

function response() {
  return { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
}
const context = { requestId: "req-1", principal: { subject: "subject-1" }, organizationId: "org-1", queryInteger: (v, d, min, max) => v === null ? d : Math.min(max, Math.max(min, Number(v))) };

test("network insights are requested in authenticated organization context", async () => {
  const res = response(); let args;
  const handled = await handleSharedNetworkReads({ ...context, req: { method: "GET" }, res, url: new URL("http://local/api/network/insights"), postgresStore: { async listPublicNetworkInsights(...a) { args = a; return { items: [] }; } } });
  assert.equal(handled, true); assert.equal(res.status, 200); assert.equal(res.body.requestId, "req-1");
  assert.deepEqual(args, ["subject-1", "org-1"]);
});

test("shared needs preserve tenant context and pagination bounds", async () => {
  const res = response(); let args;
  await handleSharedNetworkReads({ ...context, req: { method: "GET" }, res, url: new URL("http://local/api/shared-needs?limit=500&offset=-5"), postgresStore: { async listSharedNeeds(...a) { args = a; return { data: [] }; } } });
  assert.deepEqual(args, ["subject-1", "org-1", { limit: 100, offset: 0 }]);
  assert.equal(res.status, 200);
});

test("unmatched paths and unsupported methods fall through", async () => {
  const res = response();
  assert.equal(await handleSharedNetworkReads({ ...context, req: { method: "POST" }, res, url: new URL("http://local/api/shared-needs"), postgresStore: {} }), false);
  assert.equal(await handleSharedNetworkReads({ ...context, req: { method: "GET" }, res, url: new URL("http://local/api/other"), postgresStore: {} }), false);
});
