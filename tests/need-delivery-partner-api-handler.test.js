import test from "node:test";
import assert from "node:assert/strict";
import { handleNeedDeliveryPartnerMatches } from "../src/api/domains/needs/delivery-partner-handlers.js";

function response() { return { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } }; }
const id = "123e4567-e89b-42d3-a456-426614174000";
const context = { requestId: "req-1", principal: { subject: "subject-1" }, organizationId: "org-1", queryInteger: (v,d,min,max) => v === null ? d : Math.min(max, Math.max(min, Number(v))) };

test("delivery partner matching is tenant scoped and bounds requested result count", async () => {
  const res = response(); let args;
  const handled = await handleNeedDeliveryPartnerMatches({ ...context, req: { method: "GET" }, res, url: new URL(`http://local/api/needs/${id}/delivery-partners?limit=500`), postgresStore: { async matchDeliveryPartnersForNeed(...values) { args = values; return [{ partnerId: "p1" }]; } } });
  assert.equal(handled, true); assert.equal(res.status, 200);
  assert.deepEqual(args, ["subject-1", "org-1", id, { limit: 50 }]);
  assert.deepEqual(res.body.data, [{ partnerId: "p1" }]); assert.equal(res.body.requestId, "req-1");
});

test("invalid need identifiers, unrelated paths and unsupported methods fall through", async () => {
  const res = response(); const store = {};
  assert.equal(await handleNeedDeliveryPartnerMatches({ ...context, req: { method: "GET" }, res, url: new URL("http://local/api/needs/not-a-uuid/delivery-partners"), postgresStore: store }), false);
  assert.equal(await handleNeedDeliveryPartnerMatches({ ...context, req: { method: "POST" }, res, url: new URL(`http://local/api/needs/${id}/delivery-partners`), postgresStore: store }), false);
  assert.equal(await handleNeedDeliveryPartnerMatches({ ...context, req: { method: "GET" }, res, url: new URL("http://local/api/needs"), postgresStore: store }), false);
});
